-- ============================================================
-- V15：通知投递的本地事件表（outbox）
--
-- 解决什么问题：
--   改造前的链路是「主事务提交 → @Async 监听器写通知 → 失败只打一行 warn」。
--   业务已经成功，但通知可能永久丢失，而且丢了没有任何痕迹可查
--   （只有日志里一条 warn，没人会去翻）。
--
-- 现在：
--   1) 主事务**提交前**把"该发这条通知"写进本表（与业务同一个事务）——
--      业务回滚则事件一起回滚，业务成功则事件一定在；
--   2) 提交后立即投递一次，延迟与改造前一致；
--   3) 投递失败的行留在表里，由定时任务按退避重试，超过上限转死信（status=2）。
--
-- 为什么不用消息队列：当前是单实例、量级只有万级帖子，多一个中间件换不来收益，
--   但"事件与业务同事务"这个收益是**不依赖中间件**的，先拿到。
--   status/retry_count 的语义与 MQ 的 ACK/重投一一对应，将来换 MQ 时这张表就是对照物。
--
-- ⚠️ next_retry_at 同时充当**租约**：投递中的行会被推后一段时间，
--    这样多实例部署时，另一个实例扫描不会重复投递同一行。
-- ============================================================

CREATE TABLE IF NOT EXISTS t_notification_outbox
(
    id            BIGINT   NOT NULL AUTO_INCREMENT COMMENT '主键',
    receiver_id   BIGINT   NOT NULL COMMENT '接收者',
    sender_id     BIGINT            DEFAULT NULL COMMENT '触发者（系统通知为 NULL）',
    type          TINYINT  NOT NULL COMMENT '通知类型，取值同 t_notification.type',
    target_type   TINYINT           DEFAULT NULL COMMENT '1 帖子 2 评论',
    target_id     BIGINT            DEFAULT NULL COMMENT '目标 ID',
    extra         VARCHAR(255)      DEFAULT NULL COMMENT '附加文案（如被回复的标题）',
    status        TINYINT  NOT NULL DEFAULT 0 COMMENT '0 待投递 1 已投递 2 死信',
    retry_count   INT      NOT NULL DEFAULT 0 COMMENT '已失败次数',
    next_retry_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '下次可投递时间（兼作租约）',
    last_error    VARCHAR(255)      DEFAULT NULL COMMENT '最后一次失败原因（截断）',
    create_time   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
    update_time   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
    PRIMARY KEY (id),
    -- 扫描条件固定是 (status, next_retry_at)，一条联合索引足够
    KEY idx_due (status, next_retry_at)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci COMMENT ='通知投递事件表（outbox）';
