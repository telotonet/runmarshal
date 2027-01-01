import { randomBytes } from 'node:crypto'
import { getConfig, own } from './config.ts'
import { pushCommit } from './git.ts'
import { redact } from './secrets.ts'
import { jiraComment, jiraLink, jiraMove, mergeRequest, openMerge, openRequest, sayInChat, serviceOf } from './services.ts'
import type { MergeRequest } from './services.ts'
import type { Store } from './store.ts'
import { tr } from '../web/language.ts'

// What goes out to other people in the name of the owner. Each thing is written down first, and by default he says yes to it.

export type Post =
  | { kind: 'chat', service?: string, to: string }
  | { kind: 'comment', tracker: string, key: string }
  | { kind: 'move', tracker: string, key: string, status: string }
  | { kind: 'request', service?: string }
  | { kind: 'merge', service: string, project: string, dir: string, commit: string, branch: string, target: string, iid?: number, tracker?: string, key?: string } // iid: only this one may grow

export interface Out {
  id: string
  title: string            // "Написать @ivan в Rocket.Chat", of a merge request and a request its own title is `subject`
  subject?: string
  text: string             // the owner may change it before it goes
  post: Post
  run?: string
  crew?: string
  state: 'asks' | 'going' | 'sent' | 'refused' | 'failed'
  at: number
  doneAt?: number
  error?: string
  result?: { url?: string, key?: string, merge?: MergeRequest }
}

export class Outbox {
  private store: Store
  private works = new Set<Promise<unknown>>()
  constructor(store: Store) {
    this.store = store
    // It may have gone out just before the end, so it never goes again by itself.
    for (const out of store.docs<Out>('out')) if (out.state === 'going') this.put({ ...out, state: 'failed', error: tr('Служба перезапускалась в этот момент. Проверьте, не ушло ли уже, и повторите, если нет') })
  }
  private put(out: Out): Out { return this.store.putDoc('out', out.id, out) }
  get(id: string): Out | undefined { return this.store.doc<Out>('out', id) }
  waiting(): Out[] { return this.store.docs<Out>('out').filter(({ state }) => state === 'asks' || state === 'failed') }

  /** `free`: the owner has allowed such things to go without asking. */
  add(out: Omit<Out, 'id' | 'state' | 'at'>, free = false): Out {
    const made = this.put({ ...out, text: redact(out.text), id: randomBytes(6).toString('hex'), state: 'asks', at: Date.now() })
    if (free) void this.send(made.id)
    return made
  }

  async send(id: string, { text, subject }: { text?: string, subject?: string } = {}): Promise<Out> {
    const out = this.get(id)
    if (!out) throw new Error(tr('Этого письма больше нет'))
    if (out.state !== 'asks' && out.state !== 'failed') throw new Error(out.state === 'going' ? tr('Уже отправляется') : tr('Уже решено'))
    const going = this.put({ ...out, ...(text !== undefined && { text }), ...(subject?.trim() && { subject: subject.trim() }), state: 'going', error: undefined })
    const work = this.perform(going).then(
      result => this.put({ ...going, state: 'sent', doneAt: Date.now(), result }),
      error => this.put({ ...going, state: 'failed', error: redact((error as Error).message).slice(0, 500) }))
    this.works.add(work)
    return work.finally(() => this.works.delete(work))
  }

  refuse(id: string): Out {
    const out = this.get(id)
    if (!out || out.state === 'going' || out.state === 'sent') throw new Error(tr('Уже не остановить'))
    return this.put({ ...out, state: 'refused', doneAt: Date.now() })
  }

  async close(): Promise<void> { await Promise.allSettled(this.works) }

  private async perform({ post, text, subject = '' }: Out): Promise<Out['result']> {
    const tracker = (id: string) => own(getConfig().trackers ?? {}, id) ?? (() => { throw new Error(tr('Эта Jira отключена')) })()
    switch (post.kind) {
      case 'chat': await sayInChat(serviceOf(this.store, 'rocketchat', post.service), post.to, text); return {}
      case 'comment': await jiraComment(tracker(post.tracker), post.key, text); return {}
      case 'move': await jiraMove(tracker(post.tracker), post.key, post.status); return {}
      case 'request': return { key: await openRequest(serviceOf(this.store, 'desk', post.service), subject, text) }
      case 'merge': {
        const service = serviceOf(this.store, 'gitlab', post.service)
        // The owner has agreed to one merge request: when it is over, his yes does not open another.
        const same = async () => {
          const old = await mergeRequest(service, post.project, post.iid!)
          if (old.state !== 'opened') throw new Error(tr`MR !${old.iid} уже не открыт. Нажмите «Повторить», и правки пойдут новым MR`)
          return old
        }
        if (post.iid) await same()
        await pushCommit(post.dir, post.commit, post.branch)
        const merge = post.iid ? await same() : await openMerge(service, post.project, { branch: post.branch, target: post.target, title: subject, text })
        // The ticket points to it; without that link the work still goes on.
        if (post.tracker && post.key) await jiraLink(tracker(post.tracker), post.key, merge.url, `MR !${merge.iid}: ${subject}`).catch(error => console.error(`no link in ${post.key}: ${redact(error.message)}`))
        return { url: merge.url, merge }
      }
    }
  }
}
