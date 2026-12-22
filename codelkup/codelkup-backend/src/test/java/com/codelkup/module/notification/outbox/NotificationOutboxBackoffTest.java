package com.codelkup.module.notification.outbox;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * outbox 退避策略的纯函数测试。
 *
 * <p>为什么单独测这个：退避算错不会让测试变红，只会让"失败的通知"在错误的时间重试
 * （太密会打爆数据库，太疏等于没重试）。这是一个看不出来、但真出事时很重要的常量。
 */
class NotificationOutboxBackoffTest {

    @Test
    @DisplayName("退避按三次方递增：5 → 15 → 45 → 135")
    void backoffGrowsCubically() {
        assertEquals(5, NotificationOutboxDispatcher.backoffSeconds(1));
        assertEquals(15, NotificationOutboxDispatcher.backoffSeconds(2));
        assertEquals(45, NotificationOutboxDispatcher.backoffSeconds(3));
        assertEquals(135, NotificationOutboxDispatcher.backoffSeconds(4));
    }

    @Test
    @DisplayName("超过上限后封顶在 300 秒，不会溢出成负数")
    void backoffIsCapped() {
        assertEquals(300, NotificationOutboxDispatcher.backoffSeconds(5));
        assertEquals(300, NotificationOutboxDispatcher.backoffSeconds(9));
        assertEquals(300, NotificationOutboxDispatcher.backoffSeconds(100));
    }

    @Test
    @DisplayName("退避时间单调不减（防止改常量时出现反转）")
    void backoffIsMonotonic() {
        for (int retry = 2; retry <= 10; retry++) {
            assertTrue(NotificationOutboxDispatcher.backoffSeconds(retry)
                            >= NotificationOutboxDispatcher.backoffSeconds(retry - 1),
                    "第 " + retry + " 次的退避不应小于上一次");
        }
    }
}
