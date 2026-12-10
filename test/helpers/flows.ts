import type { Kitty } from '../../src/engine.js'
import type { FakePayments } from './payments.js'

/** A member pays `amountKobo` into a pool, all the way to confirmed. Returns the contribution. */
export async function contribute(
  kitty: Kitty,
  payments: FakePayments,
  pool: string,
  member: string,
  amountKobo: number,
) {
  const started = await kitty.startContribution({ pool, member, amountKobo })
  if (!started.ok) throw new Error(`startContribution refused: ${started.code}`)
  payments.pay(payments.checkoutFor(started.contribution.id).id)
  const settled = await kitty.settleContribution({ contributionId: started.contribution.id })
  if (!settled.ok) throw new Error(`settleContribution refused: ${settled.code}`)
  if (settled.contribution.status !== 'confirmed') throw new Error(`still ${settled.contribution.status}`)
  return settled.contribution
}
