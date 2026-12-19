import { useAuthStore } from '../stores/auth'

/**
 * Whether the server will answer this user's herd requests: `GET /api/animals` and
 * `/api/animals/:id` need can_manage_animals. Other workers get the whole herd through
 * sync, so their screens use the phone's copy; asking would only be refused and show
 * "You don't have permission" for nothing.
 */
export function mayAskForAnimals(): boolean {
  const auth = useAuthStore()
  return !auth.user || auth.hasPermission('can_manage_animals')
}
