package com.codelkup.module.notification.outbox;

import com.codelkup.module.notification.entity.NotificationOutbox;
import com.codelkup.module.notification.event.NotificationEvent;
import com.codelkup.module.notification.mapper.NotificationOutboxMapper;
import com.codelkup.module.notification.service.NotificationService;
import com.codelkup.module.notification.sse.SseService;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;

/**
 * 通知投递器：把 outbox 里的事件变成真正的通知。
 *
 * <h2>为什么有两条投递路径</h2>
 * <ul>
 *   <li><b>提交后立即投递</b>（{@link #deliverById}）：正常路径。延迟与改造前一致，
 *       用户点完"关注"刷新页面就能看到通知 —— 如果只靠定时扫描，
 *       最坏会多等一个扫描周期，这是用户能感知到的退化。</li>
 *   <li><b>定时补偿</b>（{@link #poll}）：异常路径。进程被杀、数据库抖动、
 *       通知插入被约束拒绝……这些情况下行还留在表里，扫描会把它捞起来重投。</li>
 * </ul>
 *
 * <h2>幂等靠什么</h2>
 * <p>"插入通知"与"把事件标记为已投递"在**同一个事务**里完成，
 * 所以不存在"插了但没标记"导致重复投递的窗口。再加一层：
 * {@link NotificationService#insertOnly} 本身有"同源未读只留一条"的去重，
 * 即使事务语义被将来的改动破坏，也不会刷屏。
 *
 * <h2>失败会怎样</h2>
 * <p>按 5s → 15s → 45s → 135s → 300s 退避重试；第 5 次仍失败转死信（status=2）
 * 并打 error 日志。死信行保留在表里，不会自动删除 —— 丢一条通知可以接受，
 * 但"悄悄丢掉"不可接受。
 *
 * @author 刘
 */
@Slf4j
@Component
public class NotificationOutboxDispatcher {

    /** 单轮最多补偿多少条：够用即可，避免一次扫描把数据库占住 */
    private static final int BATCH = 50;
    /** 租约时长：必须大于单条投递的耗时（毫秒级），留足余量 */
    private static final int LEASE_SECONDS = 60;
    /** 重试上限：到第 5 次仍失败就转死信 */
    private static final int MAX_RETRY = 5;
    /** 退避上限 */
    private static final int MAX_BACKOFF_SECONDS = 300;

    private final NotificationOutboxMapper outboxMapper;
    private final NotificationService notificationService;
    private final SseService sseService;
    private final TransactionTemplate tx;

    public NotificationOutboxDispatcher(NotificationOutboxMapper outboxMapper,
                                        NotificationService notificationService,
                                        SseService sseService,
                                        PlatformTransactionManager transactionManager) {
        this.outboxMapper = outboxMapper;
        this.notificationService = notificationService;
        this.sseService = sseService;
        this.tx = new TransactionTemplate(transactionManager);
    }

    /**
     * 提交后的立即投递（由 {@code NotificationEventListener} 在 afterCommit 阶段调用）。
     *
     * <p>失败不抛：调用方是业务请求的收尾阶段，通知投不出去不该影响响应；
     * 失败的行会被定时任务接手。
     */
    public void deliverById(Long id) {
        NotificationOutbox row;
        try {
            row = outboxMapper.findById(id);
        } catch (Exception e) {
            log.warn("读取 outbox 失败（留给定时补偿）| id={} | err={}", id, e.getMessage());
            return;
        }
        if (row == null || row.getStatus() == null || row.getStatus() != NotificationOutbox.STATUS_PENDING) {
            return;
        }
        deliver(row);
    }

    /**
     * 补偿扫描：捞出发送失败的事件重投。
     *
     * <p>先"锁定+续租"，再逐条投递（每条一个独立事务）—— 一条失败不会连累同批其它事件。
     */
    @Scheduled(initialDelayString = "${codelkup.notification.outbox-initial-delay-ms:10000}",
            fixedDelayString = "${codelkup.notification.outbox-poll-ms:5000}")
    public void poll() {
        List<NotificationOutbox> due;
        try {
            due = tx.execute(status -> {
                List<NotificationOutbox> rows = outboxMapper.lockDue(BATCH);
                for (NotificationOutbox row : rows) {
                    outboxMapper.lease(row.getId(), LEASE_SECONDS);
                }
                return rows;
            });
        } catch (Exception e) {
            // 数据库不可用时不要让调度线程挂掉：下个周期再试
            log.warn("outbox 扫描失败（下个周期重试）| err={}", e.getMessage());
            return;
        }
        if (due == null || due.isEmpty()) {
            return;
        }
        log.info("outbox 补偿投递 | 条数={}", due.size());
        for (NotificationOutbox row : due) {
            deliver(row);
        }
    }

    private void deliver(NotificationOutbox row) {
        NotificationEvent event = row.toEvent();
        try {
            Boolean inserted = tx.execute(status -> {
                boolean created = notificationService.insertOnly(event);
                // ⚠️ 与上面同一事务：要么"通知插入 + 事件置为已投递"一起生效，要么都不生效。
                //    否则崩溃在两者之间会重投出一条重复通知。
                outboxMapper.markDone(row.getId());
                return created;
            });
            if (Boolean.TRUE.equals(inserted)) {
                notifyUnreadSafely(row.getReceiverId());
            }
        } catch (Exception e) {
            onFailure(row, e);
        }
    }

    private void onFailure(NotificationOutbox row, Exception e) {
        int retry = (row.getRetryCount() == null ? 0 : row.getRetryCount()) + 1;
        String error = truncate(messageOf(e), 255);
        try {
            if (retry >= MAX_RETRY) {
                outboxMapper.markDead(row.getId(), error);
                // 死信必须显眼：这是唯一需要人介入的分支
                log.error("通知投递连续失败，转入死信 | id={} | receiverId={} | type={} | retry={} | err={}",
                        row.getId(), row.getReceiverId(), row.getType(), retry, error);
            } else {
                int delay = backoffSeconds(retry);
                outboxMapper.markRetry(row.getId(), error, delay);
                log.warn("通知投递失败，{}s 后重试 | id={} | retry={} | err={}",
                        delay, row.getId(), retry, error);
            }
        } catch (Exception markError) {
            // 连"记录失败"都写不进去：行还停在租约状态，到期后会被重新扫到
            log.warn("outbox 状态更新失败 | id={} | err={}", row.getId(), markError.getMessage());
        }
    }

    private void notifyUnreadSafely(Long receiverId) {
        try {
            sseService.notifyUnread(receiverId);
        } catch (Exception e) {
            // 通知已经落库了，推不出去只影响"实时"，轮询接口仍能读到
            log.warn("未读数推送失败（通知已落库）| receiverId={} | err={}", receiverId, e.getMessage());
        }
    }

    /**
     * 第 n 次失败的退避秒数：5 → 15 → 45 → 135 → 300（封顶）。
     *
     * <p>包级可见是为了让单测直接验证这张表，不必启动 Spring。
     */
    static int backoffSeconds(int retryCount) {
        int seconds = 5;
        for (int i = 1; i < retryCount; i++) {
            seconds *= 3;
            if (seconds >= MAX_BACKOFF_SECONDS) {
                return MAX_BACKOFF_SECONDS;
            }
        }
        return seconds;
    }

    private static String messageOf(Exception e) {
        String msg = e.getMessage();
        return msg == null || msg.isBlank() ? e.getClass().getSimpleName() : msg;
    }

    private static String truncate(String text, int max) {
        if (text == null || text.length() <= max) {
            return text;
        }
        return text.substring(0, max);
    }
}
