/** Name of a farm's database; without a farm (a super admin) the shared default one. */
export const farmDbName = (farmId?: string | null) =>
  farmId ? `myherder_db_${farmId}` : 'myherder_db'
