const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const createCustomOrdersRoutes = require('../routes/android/customOrders');

test('Android API exposes Demo Mode and hides flagged custom orders', async t => {
  const orders = [
    {
      id: 1,
      name: 'Visible order',
      hideInDemoMode: false,
      items: [{ id: 4, title: 'Hidden movie', mediaType: 'movie', plexKey: 'hidden-movie', isWatched: false }]
    },
    { id: 2, name: 'Hidden order', hideInDemoMode: true, items: [] }
  ];
  const prisma = {
    settings: { findUnique: async () => ({ demoMode: true }) },
    plexLibrarySection: { findMany: async () => [{ sectionKey: 'hidden-library' }] },
    plexMovie: { findMany: async () => [{ ratingKey: 'hidden-movie' }] },
    plexEpisode: { findMany: async () => [] },
    customOrder: {
      findMany: async ({ where }) => orders.filter(order => !where || order.hideInDemoMode === where.hideInDemoMode),
      findUnique: async ({ where }) => orders.find(order => order.id === where.id)
    }
  };
  const app = express();
  app.use('/api/android', createCustomOrdersRoutes(prisma));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}/api/android`;
  const configResponse = await fetch(`${baseUrl}/app-config`);
  assert.deepEqual(await configResponse.json(), { demoMode: true });

  const ordersResponse = await fetch(`${baseUrl}/custom-orders`);
  const ordersData = await ordersResponse.json();
  assert.deepEqual(ordersData.data.orders.map(order => order.id), [1]);
  assert.equal(ordersData.data.orders[0].totalItems, 0);

  const hiddenOrderResponse = await fetch(`${baseUrl}/custom-orders/2/items`);
  assert.equal(hiddenOrderResponse.status, 404);

  const visibleOrderItemsResponse = await fetch(`${baseUrl}/custom-orders/1/items`);
  const visibleOrderItemsData = await visibleOrderItemsResponse.json();
  assert.deepEqual(visibleOrderItemsData.data.items, []);
});
