// Refund policy of the Acme sample project:
// delivered orders can be refunded within 30 days of delivery.
const deliveredOrders: Record<string, { deliveryDate: string; total: number }> = {
  'ACME-10003': { deliveryDate: '2026-11-25', total: 149.0 },
};

const toolArgs = (input.data && input.data.toolArgs) || {};
const orderId = String(toolArgs.orderId || '').trim().toUpperCase();
const reason = String(toolArgs.reason || '').trim();
const order = deliveredOrders[orderId];

if (!order) {
  input.refundResult = JSON.stringify({ approved: false, orderId, why: 'Only delivered orders can be refunded.' });
} else {
  const daysSinceDelivery = moment().diff(moment(order.deliveryDate), 'days');

  if (daysSinceDelivery > 30) {
    input.refundResult = JSON.stringify({ approved: false, orderId, why: 'The 30-day refund window has passed.' });
  } else {
    const refundId = 'RF-' + orderId.slice(5) + '-' + moment().format('MMDD');
    input.refundResult = JSON.stringify({ approved: true, orderId, refundId, amount: order.total, reason });
  }
}