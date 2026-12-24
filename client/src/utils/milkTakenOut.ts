/** Whether this worker may change (edit or delete) a milk taken out entry: their own, or any as admin. */
export function canChangeTakenOut(
  row: { recorded_by?: string | null },
  user: { id?: string } | null | undefined,
  isAdmin: boolean
): boolean {
  return isAdmin || (!!row.recorded_by && row.recorded_by === user?.id)
}
