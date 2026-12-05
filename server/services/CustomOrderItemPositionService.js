const failure = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const validId = value => Number.isInteger(value) && value > 0 && value <= 2147483647;

class CustomOrderItemPositionService {
  constructor(prisma) {
    this.prisma = prisma;
  }

  async move(orderId, itemId, position) {
    if (!validId(orderId) || !validId(itemId)) throw failure('Invalid custom order or item ID', 400);
    if (!Number.isSafeInteger(position) || position < 1) {
      throw failure('Position must be a positive whole number', 400);
    }

    return this.prisma.$transaction(async tx => {
      const order = await tx.customOrder.findUnique({
        where: { id: orderId },
        select: { items: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, sortOrder: true } } }
      });
      if (!order) throw failure('Custom order not found', 404);
      const fromIndex = order.items.findIndex(item => item.id === itemId);
      if (fromIndex === -1) throw failure('Item not found in this custom order', 404);
      if (position > order.items.length) {
        throw failure(`Position must be between 1 and ${order.items.length}`, 400);
      }

      const [item] = order.items.splice(fromIndex, 1);
      order.items.splice(position - 1, 0, item);
      for (const [index, entry] of order.items.entries()) {
        if (entry.sortOrder !== index + 1) {
          await tx.customOrderItem.update({
            where: { id: entry.id }, data: { sortOrder: index + 1 }
          });
        }
      }
      return { position, itemCount: order.items.length };
    }, { isolationLevel: 'Serializable', timeout: 30000 });
  }
}

module.exports = CustomOrderItemPositionService;
