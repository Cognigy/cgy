// Mock order data for the Acme sample project
type Order = {
  status: string;
  deliveryDate: string;
  total: number;
  items: string[];
};

const orders: Record<string, Order> = {
  'ACME-10001': {
    status: 'shipped',
    deliveryDate: '2026-12-02',
    total: 89.9,
    items: ['Cast iron skillet'],
  },
  'ACME-10002': {
    status: 'packed',
    deliveryDate: '2026-12-05',
    total: 24.5,
    items: ['Linen tea towels (set of 3)'],
  },
  'ACME-10003': {
    status: 'delivered',
    deliveryDate: '2026-11-25',
    total: 149.0,
    items: ['Espresso machine'],
  },
};

const toolArgs = (input.data && input.data.toolArgs) || {};
const orderId = String(toolArgs.orderId || '').trim().toUpperCase();
const order = orders[orderId];

if (order) {
  input.orderLookup = JSON.stringify({ found: true, orderId, ...order });
} else {
  input.orderLookup = JSON.stringify({ found: false, orderId });
}