#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
一键集成回归：起一套**一次性**栈 → 等它真的能服务 → 跑金路径走查 → 拆栈。

为什么需要它（而不是"记得先 docker compose up 再跑脚本"）：
  手工顺序里最容易漏的两步，恰好是集成测试最容易假失败的两步 ——
   1) **等健康**：容器 Up 不等于能服务（Flyway 还在迁移、Redis 还没 AUTH 完），
      脚本早跑几秒就会得到一堆 500，然后被当成"代码坏了"；
   2) **拆干净**：留下的卷会让下一次跑复用上一次的数据，
      "注册两个账号"变成 40901、"采纳"变成已采纳 —— 失败原因完全跑偏。
  这两件事放进代码里，回归才是"一条命令、结论唯一"。

与 verify-demo-path.py 的分工：
  - 本脚本 = **环境生命周期**（起栈 / 等健康 / 拆栈 / 失败时倒日志）；
  - verify-demo-path.py = **业务链路**（登录→提问→回答→通知→采纳→搜索→清理），
    对任意 URL 都能跑，因此同一个脚本既能验 CI 里的一次性栈，也能验线上演示站。

用法：
    python3 deploy/run-e2e.py                 # 重建镜像 + 起栈 + 走查 + 拆栈
    python3 deploy/run-e2e.py --no-build      # 用本地已有镜像（改完代码要自己先 build）
    python3 deploy/run-e2e.py --keep-up       # 跑完保留现场（排查用，下次跑前仍会先重置）
    python3 deploy/run-e2e.py --keep-data     # 走查不清理帖子/互动（人工查看用）
    python3 deploy/run-e2e.py --site http://127.0.0.1:8090   # 不对栈做事，只对已有站点走查

退出码：0 = 走查全通过；1 = 有失败；2 = 环境没起来（与业务失败区分开，
便于 CI 上"到底是代码坏了还是环境没起来"一眼可见）。
"""
from __future__ import annotations

import argparse
import json
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT / ".env.e2e"
PROJECT = "codelkup-e2e"
COMPOSE_BASE = ["-f", "docker-compose.yml", "-f", "docker-compose.e2e.yml"]
VERIFIER = ROOT / "deploy" / "verify-demo-path.py"

# 本机若设了 HTTP_PROXY（企业代理 / 抓包工具），对 127.0.0.1 的探测会被代理吞掉，
# 表现为"容器 healthy 但脚本连不上"——探活一律绕开代理。
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def log(msg):
    print(msg, flush=True)


def fail_annotation(title, text, limit=8):
    """把失败原因写成 GitHub Actions 注释（::error::），让它出现在运行页的“说明”面板里。

    理由：CI 里失败时，真正的原因埋在几百行日志中间，翻起来很费劲；
    而 GitHub 会把带 ::error:: 前缀的行直接渲染到摘要页 —— 一眼可见。
    本地执行时这些前缀没有副作用（只是多几个字）。
    """
    log("[FAIL] " + title)
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()][:limit]
    if not lines:
        print("::error::" + title, flush=True)
        return
    for line in lines:
        # % 是 GitHub 注释里的转义符；\r 在日志里没意义
        print("::error::" + line.replace("%", "%25").replace("\r", ""), flush=True)


def compose(*args, capture=False):
    cmd = ["docker", "compose", "-p", PROJECT, "--env-file", str(ENV_FILE)] + COMPOSE_BASE + list(args)
    log("  $ " + " ".join(cmd[3:]))
    kw = {}
    if capture:
        kw = {"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT, "universal_newlines": True}
    return subprocess.run(cmd, cwd=str(ROOT), **kw)


def write_env_file(port):
    """每次跑都换一套随机口令 —— 它们只活在一次回归里，不需要、也不应该被人记住。"""
    lines = [
        "# 由 deploy/run-e2e.py 生成，仅供 codelkup-e2e 项目使用；不要提交（.gitignore 已覆盖）",
        "MYSQL_ROOT_PASSWORD=" + secrets.token_hex(16),
        "DB_NAME=codelkup",
        "DB_USERNAME=codelkup",
        "DB_PASSWORD=" + secrets.token_hex(16),
        "REDIS_PASSWORD=" + secrets.token_hex(16),
        "JWT_SECRET=" + secrets.token_hex(32),
        "E2E_WEB_PORT=%d" % port,
        "CORS_ALLOWED_ORIGINS=http://127.0.0.1:%d,http://localhost:%d" % (port, port),
        "REGISTRATION_ENABLED=true",
    ]
    ENV_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")


def health(port):
    url = "http://127.0.0.1:%d/api/system/health" % port
    try:
        with _opener.open(url, timeout=5) as resp:
            body = json.loads(resp.read().decode("utf-8") or "{}")
    except Exception:
        return False, ""
    data = body.get("data") or {}
    ok = body.get("code") == 0 and data.get("mysql") == "UP" and data.get("redis") == "UP"
    return ok, json.dumps(data, ensure_ascii=False)


def wait_healthy(port, timeout):
    """等**业务可用**，而不是等容器 Up：口径与镜像里的 HEALTHCHECK 一致。"""
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        ok, detail = health(port)
        if ok:
            log("  [OK] 站点健康：%s" % detail)
            return True
        last = detail
        time.sleep(2)
    log("  [FAIL] %ds 内没等到健康：%s" % (timeout, last or "无响应"))
    return False


def dump_logs(tail=60):
    log("\n---- backend 日志（末 %d 行）----" % tail)
    r = compose("logs", "--no-color", "--tail", str(tail), "backend", capture=True)
    if r.stdout:
        print(r.stdout.rstrip())
    log("---- 日志结束 ----\n")


def run_verifier(site, keep_data):
    cmd = [sys.executable, str(VERIFIER), "--site", site]
    if keep_data:
        cmd.append("--keep")
    log("\n==== 金路径走查：%s ====" % site)
    return subprocess.run(cmd, cwd=str(ROOT)).returncode


def main():
    ap = argparse.ArgumentParser(description="集成回归：一次性栈 + 金路径走查")
    ap.add_argument("--site", help="只对已存在的站点走查（不对 docker 栈做任何操作）")
    ap.add_argument("--port", type=int, default=8091, help="一次性栈对宿主机暴露的端口（默认 8091）")
    ap.add_argument("--no-build", action="store_true", help="不重建镜像，直接用本地已有的")
    ap.add_argument("--keep-up", action="store_true", help="跑完不拆栈（排查用）")
    ap.add_argument("--keep-data", action="store_true", help="走查后不清理业务数据")
    ap.add_argument("--timeout", type=int, default=420, help="等站点健康的上限秒数（默认 420）")
    args = ap.parse_args()

    if args.site:
        return run_verifier(args.site, args.keep_data)

    log("集成回归：project=%s port=%d" % (PROJECT, args.port))
    log("[1/5] 生成一次性环境变量 -> %s" % ENV_FILE.name)
    write_env_file(args.port)

    code = 0
    up = False
    try:
        # 上一次异常退出可能留下半套栈/卷；先清干净，保证"这一次"从空库开始
        log("[2/5] 清理上次残留（含数据卷）")
        compose("down", "-v", "--remove-orphans", capture=True)

        log("[3/5] 启动一次性栈%s" % ("" if args.no_build else "（重建镜像，首次会比较久）"))
        build_args = [] if args.no_build else ["--build"]
        r = compose("up", "-d", *build_args, capture=True)
        if r.returncode != 0:
            print(r.stdout or "")
            fail_annotation("起栈失败（docker compose up 返回非 0）", r.stdout)
            return 2
        up = True

        log("[4/5] 等站点可用（上限 %ds）" % args.timeout)
        if not wait_healthy(args.port, args.timeout):
            dump_logs()
            fail_annotation("站点在 %ds 内没有就绪" % args.timeout, "")
            return 2

        log("[5/5] 跑金路径")
        code = run_verifier("http://127.0.0.1:%d" % args.port, args.keep_data)
        if code != 0:
            dump_logs()
        return code
    finally:
        if up and not args.keep_up:
            log("\n拆栈（含数据卷）…")
            compose("down", "-v", "--remove-orphans", capture=True)
        elif args.keep_up:
            log("\n已保留现场：http://127.0.0.1:%d   （拆栈：docker compose -p %s down -v）"
                % (args.port, PROJECT))


if __name__ == "__main__":
    sys.exit(main())
