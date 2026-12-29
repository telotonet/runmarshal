import type { Config, OwnRole, RoleConfig, RoleId, Task } from './types.ts'

type Role = RoleConfig & { title: string, duty: string }

export const ROLES: Record<RoleId, Role> = {
  lead: { title: 'Ведущий', duty: 'Читает проект и делит задачу на шаги' },
  builder: { title: 'Исполнитель', duty: 'Делает работу и доводит её до конца' },
  reviewer: { title: 'Проверяющий', duty: 'Смотрит результат свежим взглядом' },
}

// What a crew says about a role wins over the common settings.
export function roleOf(config: Config, role: string, crew?: string): Role {
  const own = crew !== undefined && Object.hasOwn(config.crews, crew) ? config.crews[crew].roles?.[role] : undefined
  // A step may outlive the role it was made for.
  return Object.hasOwn(ROLES, role) ? { ...ROLES[role as RoleId], ...config.roles[role as RoleId], ...own } : { title: role, duty: '', ...own }
}

/** The roles that the owner has made for this crew. */
export function ownRoles(config: Config, crew?: string): OwnRole[] {
  const roles = crew !== undefined && Object.hasOwn(config.crews, crew) ? config.crews[crew].roles ?? {} : {}
  return Object.entries(roles).filter(([id]) => !Object.hasOwn(ROLES, id))
    .map(([id, { title = id, duty = '', looks, after }]) => ({ id, title, duty, ...(looks && { looks }), ...(after && { after }) }))
}

// Looks, but does not change files. Whoever looks for new work does not either, whatever his role is.
export const isReader = ({ role, step, looks }: Pick<Task, 'role' | 'step' | 'looks'>): boolean => step === 'look' || looks === true || role === 'lead' || role === 'reviewer'
