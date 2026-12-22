package com.codelkup.module.user.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import lombok.Data;

/**
 * 登录请求。
 *
 * <p>邮箱即登录凭证，无独立 username 字段（对应 DEV-DOC §7.3 登录方案决策）。
 *
 * @author 刘
 */
@Data
@Schema(description = "登录请求")
public class LoginRequest {

    @Schema(description = "邮箱", example = "user@example.com", requiredMode = Schema.RequiredMode.REQUIRED)
    @NotBlank(message = "邮箱不能为空")
    // ⚠️ 安全审计 run-2：补长度上限。此前登录 DTO 无任何长度约束，而未净化的 email
    //    会被拼进 Redis 限流桶键（键长由请求方决定 → 内存放大）；password 未限长即进 BCrypt。
    //    这里**有意不加 @Email**：登录只需要阻断超长输入，格式非法者最终也会因为
    //    "查不到该用户"而失败；加格式校验会把响应从"凭证错误"改成"参数错误"，
    //    改变既有语义且无安全收益（两种响应都不泄露账号是否存在）。
    @Size(max = 100, message = "邮箱长度不能超过 100 个字符")
    private String email;

    @Schema(description = "密码", example = "abc12345", requiredMode = Schema.RequiredMode.REQUIRED)
    @NotBlank(message = "密码不能为空")
    @Size(max = 32, message = "密码长度不能超过 32 个字符")
    private String password;
}
