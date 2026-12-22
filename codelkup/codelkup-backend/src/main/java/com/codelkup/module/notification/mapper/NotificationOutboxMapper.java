package com.codelkup.module.notification.mapper;

import com.codelkup.module.notification.entity.NotificationOutbox;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Options;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * outbox 表的读写。
 *
 * <p>用注解而不是 XML：这里只有 7 条固定语句，没有动态拼接，
 * 放在接口上比再开一个 XML 更容易保持"语句与语义在一起"。
 *
 * @author 刘
 */
@Mapper
public interface NotificationOutboxMapper {

    /** 写入一条待投递事件（在业务事务内调用，随业务一起提交/回滚） */
    @Insert("INSERT INTO t_notification_outbox (receiver_id, sender_id, type, target_type, target_id, extra) "
            + "VALUES (#{receiverId}, #{senderId}, #{type}, #{targetType}, #{targetId}, #{extra})")
    @Options(useGeneratedKeys = true, keyProperty = "id")
    int insert(NotificationOutbox row);

    @Select("SELECT * FROM t_notification_outbox WHERE id = #{id}")
    NotificationOutbox findById(@Param("id") Long id);

    /**
     * 取一批到期未投递的事件。
     *
     * <p>⚠️ {@code FOR UPDATE SKIP LOCKED} 是多实例下的正确做法：被别的实例锁住的行直接跳过，
     * 不需要分布式锁，也不会因为一行卡住而堵住整批。
     * ⚠️ 必须与外层的租约更新在**同一个事务**里，否则锁一放开就失去了防重意义。
     */
    @Select("SELECT * FROM t_notification_outbox "
            + "WHERE status = 0 AND next_retry_at <= NOW() "
            + "ORDER BY id LIMIT #{limit} FOR UPDATE SKIP LOCKED")
    List<NotificationOutbox> lockDue(@Param("limit") int limit);

    /** 续租：把下次可扫描时间推后，避免投递期间被另一个实例重复取走 */
    @Update("UPDATE t_notification_outbox SET next_retry_at = DATE_ADD(NOW(), INTERVAL #{seconds} SECOND) "
            + "WHERE id = #{id} AND status = 0")
    int lease(@Param("id") Long id, @Param("seconds") int seconds);

    /** 投递成功（或确认可以丢弃），与"插通知"在同一个事务里提交 */
    @Update("UPDATE t_notification_outbox SET status = 1, last_error = NULL WHERE id = #{id}")
    int markDone(@Param("id") Long id);

    /** 投递失败：记一次失败并按退避排下一次 */
    @Update("UPDATE t_notification_outbox SET retry_count = retry_count + 1, last_error = #{error}, "
            + "next_retry_at = DATE_ADD(NOW(), INTERVAL #{delaySeconds} SECOND) "
            + "WHERE id = #{id} AND status = 0")
    int markRetry(@Param("id") Long id, @Param("error") String error, @Param("delaySeconds") int delaySeconds);

    /** 超过重试上限：转死信，保留现场等人工处理 */
    @Update("UPDATE t_notification_outbox SET status = 2, last_error = #{error} WHERE id = #{id}")
    int markDead(@Param("id") Long id, @Param("error") String error);

    /** 待投递积压量（排查/看板用） */
    @Select("SELECT COUNT(*) FROM t_notification_outbox WHERE status = 0")
    long countPending();
}
