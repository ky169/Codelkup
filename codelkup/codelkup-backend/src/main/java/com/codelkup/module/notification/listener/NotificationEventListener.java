package com.codelkup.module.notification.listener;

import com.codelkup.module.notification.entity.NotificationOutbox;
import com.codelkup.module.notification.event.NotificationEvent;
import com.codelkup.module.notification.mapper.NotificationOutboxMapper;
import com.codelkup.module.notification.outbox.NotificationOutboxDispatcher;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * 通知事件监听器 —— 把"该发通知"这件事**先落进 outbox**，再投递。
 *
 * <h2>为什么从 AFTER_COMMIT + @Async 改成 BEFORE_COMMIT</h2>
 * <p>改造前是"业务提交后异步写通知，失败只打一行 warn"。问题在于：业务已经成功，
 * 通知却可能永久丢失，而且丢了只有日志里一条 warn —— 没人会去翻。
 *
 * <p>现在在 <b>BEFORE_COMMIT</b> 阶段往 outbox 表插一行：
 * <ul>
 *   <li>与业务**同一个事务**：业务回滚则事件一起回滚，业务成功则事件一定在；</li>
 *   <li>代价是给业务请求多了一次 INSERT（亚毫秒级），换来"事件不会凭空消失"；</li>
 *   <li>因此这里<b>不能是 @Async</b> —— 异步线程拿不到那个事务，插进去的就不是同一份了。</li>
 * </ul>
 *
 * <h2>投递时机</h2>
 * <p>插入时顺手注册一个 afterCommit 回调，提交后立即投递一次 ——
 * 延迟与改造前完全一致（用户点完关注刷新就能看到通知），定时扫描只兜失败的。
 *
 * <h2>异常处理</h2>
 * <p>⚠️ 这里的任何异常都<b>不能抛</b>：BEFORE_COMMIT 阶段抛出的异常会让业务事务回滚 ——
 * 一条通知记不进 outbox，不该让"关注成功"变成失败。所以失败只记录，
 * 代价是极端情况下（outbox 表写不进去）这条通知会丢，但业务不受影响。
 * 这个取舍与改造前一致，只是现在的失败面从"每次投递都可能丢"缩小到"只有写表这一下会丢"。
 *
 * @author 刘
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class NotificationEventListener {

    private final NotificationOutboxMapper outboxMapper;
    private final NotificationOutboxDispatcher dispatcher;

    @TransactionalEventListener(phase = TransactionPhase.BEFORE_COMMIT, fallbackExecution = true)
    public void onNotification(NotificationEvent event) {
        // 与 NotificationService 同口径：没有接收者、或自己触发自己的，不必进表
        if (event.receiverId() == null || event.receiverId().equals(event.senderId())) {
            return;
        }
        try {
            NotificationOutbox row = NotificationOutbox.from(event);
            outboxMapper.insert(row);
            Long id = row.getId();

            if (TransactionSynchronizationManager.isSynchronizationActive()) {
                // 提交后立即投递：正常路径下延迟与改造前一致
                TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        dispatcher.deliverById(id);
                    }
                });
            } else {
                // fallbackExecution：发布方没有事务（自成一个事务），直接投
                dispatcher.deliverById(id);
            }
        } catch (Exception e) {
            log.warn("通知事件写入 outbox 失败（该事件将丢失，业务不受影响）| receiverId={} | type={} | err={}",
                    event.receiverId(), event.type(), e.getMessage());
        }
    }
}
