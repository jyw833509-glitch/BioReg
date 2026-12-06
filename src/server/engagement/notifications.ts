import type { Db } from "../db";
import type { NotificationEvent, Prisma } from "../../generated/prisma/client";
import {
  assessmentInclude,
  assessedSeverityWhere,
  effectiveEvent,
} from "../changes/assessment";
export function notificationSeverityWhere(
  severity: string,
): Prisma.NotificationEventWhereInput {
  return {
    OR: [
      {
        change_event_id: null,
        severity: severity as Prisma.EnumImportanceFilter,
      },
      { change_event: assessedSeverityWhere(severity) },
    ],
  };
}
export function effectiveNotification<
  T extends {
    severity: string;
    change_types: string[];
    message: string;
    change_event?: Parameters<typeof effectiveEvent>[0] | null;
  },
>(n: T) {
  if (!n.change_event) return n;
  const event = effectiveEvent(n.change_event);
  return {
    ...n,
    severity: event.severity,
    change_types: event.change_types,
    message: event.corrected
      ? `历史告警已按证据复核：${event.change_summary}`
      : n.message,
    assessment_policy: event.assessment_policy,
    original_severity: n.severity,
  };
}
export interface NotificationSender {
  channel: string;
  send(event: NotificationEvent): Promise<void>;
}
export const inAppSender: NotificationSender = {
  channel: "IN_APP",
  async send() {
    /* Persistence is in-app delivery. */
  },
};
export async function deliver(
  db: Db,
  event: NotificationEvent,
  sender: NotificationSender = inAppSender,
) {
  if (event.delivery_status === "DELIVERED") return;
  try {
    if (event.channel !== sender.channel)
      throw new Error("Unsupported channel");
    await sender.send(event);
    await db.notificationEvent.update({
      where: { id: event.id },
      data: {
        delivery_status: "DELIVERED",
        delivered_at: new Date(),
        failure_reason: null,
      },
    });
  } catch {
    await db.notificationEvent.update({
      where: { id: event.id },
      data: {
        delivery_status: "FAILED",
        failure_reason: "Channel delivery failed; retry pending",
      },
    });
  }
}
export function notificationRepository(db: Db) {
  return {
    async list(
      filter: {
        state?: string;
        severity?: string;
        watchlist_id?: string;
        page?: number;
      } = {},
    ) {
      const where: Prisma.NotificationEventWhereInput = {
        channel: "IN_APP",
        delivery_status: "DELIVERED",
      };
      if (filter.state === "unread") where.read_at = null;
      if (filter.state === "read") where.read_at = { not: null };
      if (filter.severity)
        Object.assign(where, notificationSeverityWhere(filter.severity));
      if (filter.watchlist_id) where.watchlist_id = filter.watchlist_id;
      const data = await db.notificationEvent.findMany({
        where,
        include: {
          watchlist: { select: { name: true } },
          change_event: { include: assessmentInclude },
        },
        orderBy: [{ created_at: "desc" }, { id: "desc" }],
        take: 50,
        skip: ((filter.page || 1) - 1) * 50,
      });
      const total = await db.notificationEvent.count({ where });
      return { data: data.map(effectiveNotification), total };
    },
    async stats() {
      return {
        unread: await db.notificationEvent.count({
          where: {
            channel: "IN_APP",
            delivery_status: "DELIVERED",
            read_at: null,
          },
        }),
      };
    },
    async read(id?: string) {
      return db.notificationEvent.updateMany({
        where: {
          ...(id ? { id } : {}),
          channel: "IN_APP",
          delivery_status: "DELIVERED",
          read_at: null,
        },
        data: { read_at: new Date() },
      });
    },
  };
}
