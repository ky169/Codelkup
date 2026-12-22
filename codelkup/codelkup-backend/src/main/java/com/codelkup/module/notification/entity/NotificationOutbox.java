package com.codelkup.module.notification.entity;

import com.codelkup.module.notification.event.NotificationEvent;
import lombok.Data;

import java.time.LocalDateTime;

/**
 * 通知投递事件（对应 {@code t_notification_outbox}）。
 *
 * <p>字段刻意与 {@link NotificationEvent} 一一对应，而不是把事件序列化成 JSON：
 * 出事时可以直接用 SQL 查"哪条事件没投出去、发给谁、什么类型"，
 * 不用在数据库外面再解一层 JSON。
 *
 * @author 刘
 */
@Data
public class NotificationOutbox {

    /** 待投递 */
    public static final int STATUS_PENDING = 0;
    /** 已投递（含"被同源去重规则跳过"——那也是这件事的最终结论） */
    public static final int STATUS_DONE = 1;
    /** 死信：重试到上限仍未成功，需要人工看一眼 */
    public static final int STATUS_DEAD = 2;

    private Long id;
    private Long receiverId;
    private Long senderId;
    private Integer type;
    private Integer targetType;
    private Long targetId;
    private String extra;
    private Integer status;
    private Integer retryCount;
    private LocalDateTime nextRetryAt;
    private String lastError;
    private LocalDateTime createTime;
    private LocalDateTime updateTime;

    public static NotificationOutbox from(NotificationEvent event) {
        NotificationOutbox row = new NotificationOutbox();
        row.setReceiverId(event.receiverId());
        row.setSenderId(event.senderId());
        row.setType(event.type());
        row.setTargetType(event.targetType());
        row.setTargetId(event.targetId());
        row.setExtra(event.extra());
        row.setStatus(STATUS_PENDING);
        row.setRetryCount(0);
        return row;
    }

    public NotificationEvent toEvent() {
        return new NotificationEvent(receiverId, senderId, type == null ? 0 : type,
                targetType, targetId, extra);
    }
}
