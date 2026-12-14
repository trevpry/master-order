async function getHiddenLibrarySectionKeys(prisma) {
  const settings = await prisma.settings.findUnique({
    where: { id: 1 },
    select: { demoMode: true }
  });

  if (!settings?.demoMode) return [];

  const sections = await prisma.plexLibrarySection.findMany({
    where: { hideInDemoMode: true },
    select: { sectionKey: true }
  });

  return sections.map(section => section.sectionKey);
}

async function getHiddenLibraryMediaKeys(prisma) {
  const sectionKeys = await getHiddenLibrarySectionKeys(prisma);
  if (sectionKeys.length === 0) return new Set();

  const [movies, episodes] = await Promise.all([
    prisma.plexMovie.findMany({
      where: { sectionKey: { in: sectionKeys } },
      select: { ratingKey: true }
    }),
    prisma.plexEpisode.findMany({
      where: { librarySectionKey: { in: sectionKeys } },
      select: { ratingKey: true }
    })
  ]);

  return new Set([...movies, ...episodes].map(item => item.ratingKey));
}

function filterCustomOrdersForDemoMode(orders, hiddenLibraryMediaKeys) {
  const hiddenOrderIds = new Set(
    orders.filter(order => order.hideInDemoMode).map(order => order.id)
  );
  const visited = new Set();

  function filterOrder(order) {
    if (!order || order.hideInDemoMode || hiddenOrderIds.has(order.id)) return null;
    if (visited.has(order.id)) return order;
    visited.add(order.id);

    order.items = (order.items || []).filter(item => {
      if (['movie', 'episode', 'tv_episode'].includes(item.mediaType) &&
          item.plexKey &&
          hiddenLibraryMediaKeys.has(item.plexKey)) {
        return false;
      }
      if (item.mediaType === 'suborder' &&
          (hiddenOrderIds.has(item.referencedCustomOrderId) ||
           item.referencedCustomOrder?.hideInDemoMode)) {
        return false;
      }
      if (item.referencedCustomOrder) {
        item.referencedCustomOrder = filterOrder(item.referencedCustomOrder);
        if (item.mediaType === 'suborder' && !item.referencedCustomOrder) return false;
      }
      return true;
    });

    order.subOrders = (order.subOrders || []).map(filterOrder).filter(Boolean);
    return order;
  }

  return orders.map(filterOrder).filter(Boolean);
}

module.exports = {
  getHiddenLibrarySectionKeys,
  getHiddenLibraryMediaKeys,
  filterCustomOrdersForDemoMode
};
