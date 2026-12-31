/** A tiny checkout: charge the provider (with retries), then record the transaction. */
export class PaymentError extends Error {}

export async function chargeWithRetry(provider, amount, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await provider.charge(amount);
    } catch (err) {
      last = err;
    }
  }
  throw new PaymentError(`charge failed after ${attempts} attempts: ${last.message}`);
}

export async function checkout({ provider, transactions }, order) {
  const receipt = await chargeWithRetry(provider, order.amount);
  await transactions.save({ orderId: order.id, amount: order.amount, chargeId: receipt.id });
  return { status: 'paid', chargeId: receipt.id };
}
