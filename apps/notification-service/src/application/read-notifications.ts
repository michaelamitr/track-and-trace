import { translateDatabaseError } from '@tt/db'
import type pg from 'pg'
import {
  countNotifications,
  findShipmentNotifications,
  type Notification,
  type NotificationCounts,
} from '../db/notifications.js'

/** The shipment's notifications; null when the service knows nothing about the shipment (N4). */
export type GetNotifications = (shipmentId: string) => Promise<Notification[] | null>

export type CountNotifications = () => Promise<NotificationCounts>

export function createGetNotifications(deps: { pool: pg.Pool }): GetNotifications {
  return async function getNotifications(shipmentId) {
    try {
      return await findShipmentNotifications(deps.pool, shipmentId)
    } catch (err) {
      throw translateDatabaseError(err)
    }
  }
}

export function createCountNotifications(deps: { pool: pg.Pool }): CountNotifications {
  return async function count() {
    try {
      return await countNotifications(deps.pool)
    } catch (err) {
      throw translateDatabaseError(err)
    }
  }
}
