const test = require('node:test');
const assert = require('node:assert/strict');
const { filterCustomOrdersForDemoMode } = require('../utils/demoMode');

test('Shield custom orders exclude hidden orders and hidden-library media, including nested orders', () => {
  const hiddenOrder = {
    id: 2,
    hideInDemoMode: true,
    items: [{ id: 22, mediaType: 'movie', plexKey: 'visible-movie' }]
  };
  const visibleOrder = {
    id: 1,
    hideInDemoMode: false,
    items: [
      { id: 11, mediaType: 'episode', plexKey: 'hidden-episode' },
      { id: 12, mediaType: 'movie', plexKey: 'visible-movie' },
      {
        id: 13,
        mediaType: 'suborder',
        referencedCustomOrderId: 2,
        referencedCustomOrder: hiddenOrder
      }
    ],
    subOrders: [hiddenOrder]
  };

  const result = filterCustomOrdersForDemoMode(
    [visibleOrder, hiddenOrder],
    new Set(['hidden-episode'])
  );

  assert.deepEqual(result.map(order => order.id), [1]);
  assert.deepEqual(result[0].items.map(item => item.id), [12]);
  assert.deepEqual(result[0].subOrders, []);
});
