import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import {
  OrderCreatedEvent,
  OrderStatusUpdatedEvent,
} from '../events/order.events';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { UpdateOrderItemDto } from './dto/update-order-item.dto';
import { QueryOrdersDto } from './dto/query-orders.dto';
import {
  Category,
  OrderStatus,
  Prisma,
  Product,
  ProductVariant,
  Role,
} from '@prisma/client';

// Neon puede tardar más que los 5 s que Prisma da por defecto
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 15_000 };

interface StockItem {
  variantId: string;
  quantity: number;
  productName: string;
}

/** Una orden cancelada o anulada ya devolvió su stock */
const holdsStock = (status: OrderStatus): boolean =>
  status !== OrderStatus.CANCELADO && status !== OrderStatus.ANULADA;

// Mismo orden siempre: dos compras con los mismos productos no se bloquean entre sí
const byVariant = (a: StockItem, b: StockItem): number =>
  a.variantId.localeCompare(b.variantId);

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private prisma: PrismaService,
    private mailService: MailService,
    private eventEmitter: EventEmitter2,
  ) {}

  /**
   * Datos de la variante que quedan fijos en la orden.
   * Sin talla ni género si la categoría no los usa.
   */
  private getVariantSnapshot(
    variant: ProductVariant & { product: Product & { category: Category } },
  ) {
    const { hasSizes } = variant.product.category;

    return {
      variantSize: hasSizes ? variant.size : null,
      variantGender: hasSizes ? variant.gender : null,
      variantColor: variant.color,
      variantShirtColor: variant.shirtColor,
    };
  }

  /**
   * Descuenta stock solo si alcanza. La condición va en el mismo UPDATE,
   * así dos compras simultáneas no pueden llevarse la misma unidad.
   */
  private async takeStock(tx: Prisma.TransactionClient, items: StockItem[]) {
    for (const item of [...items].sort(byVariant)) {
      const { count } = await tx.productVariant.updateMany({
        where: { id: item.variantId, stock: { gte: item.quantity } },
        data: { stock: { decrement: item.quantity } },
      });

      if (count === 0) {
        throw new BadRequestException(
          `Stock insuficiente para ${item.productName}`,
        );
      }
    }
  }

  private async returnStock(tx: Prisma.TransactionClient, items: StockItem[]) {
    for (const item of [...items].sort(byVariant)) {
      await tx.productVariant.update({
        where: { id: item.variantId },
        data: { stock: { increment: item.quantity } },
      });
    }
  }

  /**
   * Bloquea la orden hasta el final de la transacción y verifica que
   * nadie le haya cambiado el estado desde que se leyó.
   */
  private async lockOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
    status: OrderStatus,
  ) {
    const { count } = await tx.order.updateMany({
      where: { id: orderId, status },
      data: { status },
    });

    if (count === 0) {
      throw new ConflictException(
        'La orden cambió mientras se procesaba. Recarga e intenta de nuevo',
      );
    }
  }

  async createOrder(userId: string, dto: CreateOrderDto) {
    this.logger.log(`Iniciando creación de orden para usuario ${userId}`);

    try {
      const cart = await this.prisma.cart.findUnique({
        where: { userId },
        include: {
          items: {
            include: {
              variant: {
                include: {
                  product: { include: { category: true } },
                },
              },
            },
          },
        },
      });

      if (!cart || cart.items.length === 0) {
        this.logger.warn(
          `Usuario ${userId} intentó crear orden con carrito vacío`,
        );
        throw new BadRequestException('El carrito está vacío');
      }

      const address = await this.prisma.address.findFirst({
        where: {
          id: dto.addressId,
          userId,
          isActive: true,
        },
      });

      if (!address) {
        this.logger.warn(
          `Dirección ${dto.addressId} no encontrada para usuario ${userId}`,
        );
        throw new NotFoundException(
          'Dirección no encontrada o no pertenece al usuario',
        );
      }

      let subtotal = 0;

      for (const item of cart.items) {
        if (!item.variant.isActive || !item.variant.product.isActive) {
          this.logger.warn(
            `Producto inactivo detectado en carrito: ${item.variant.product.name} (${item.variantId})`,
          );
          throw new BadRequestException(
            `El producto ${item.variant.product.name} ya no está disponible`,
          );
        }

        if (item.variant.stock < item.quantity) {
          this.logger.warn(
            `Stock insuficiente: ${item.variant.product.name} - Solicitado: ${item.quantity}, Disponible: ${item.variant.stock}`,
          );
          throw new BadRequestException(
            `Stock insuficiente para ${item.variant.product.name}. Disponible: ${item.variant.stock}`,
          );
        }

        const itemSubtotal = Number(item.variant.price) * item.quantity;
        subtotal += itemSubtotal;
      }

      const total = subtotal;

      const order = await this.prisma.$transaction(async (tx) => {
        // Vaciar el carrito primero evita que un doble clic cree dos órdenes
        const { count } = await tx.cartItem.deleteMany({
          where: {
            OR: cart.items.map(({ id, quantity }) => ({ id, quantity })),
          },
        });

        if (count !== cart.items.length) {
          throw new ConflictException(
            'Tu carrito cambió mientras se procesaba la compra. Revísalo e intenta de nuevo',
          );
        }

        await this.takeStock(
          tx,
          cart.items.map((item) => ({
            variantId: item.variantId,
            quantity: item.quantity,
            productName: item.variant.product.name,
          })),
        );

        return tx.order.create({
          data: {
            userId,
            addressId: dto.addressId,
            subtotal,
            total,
            status: OrderStatus.PENDING_PAYMENT,
            paymentMethod: dto.paymentMethod,
            customerNotes: dto.customerNotes,
            items: {
              create: cart.items.map((item) => ({
                variantId: item.variantId,
                productName: item.variant.product.name,
                ...this.getVariantSnapshot(item.variant),
                price: item.variant.price,
                quantity: item.quantity,
                subtotal: Number(item.variant.price) * item.quantity,
              })),
            },
          },
          include: {
            items: {
              include: {
                variant: true,
              },
            },
            address: true,
            user: {
              select: {
                id: true,
                email: true,
                name: true,
                phone: true,
              },
            },
          },
        });
      }, TRANSACTION_OPTIONS);

      this.logger.log(
        `Orden ${order.id} creada exitosamente - Total: $${total} - Items: ${cart.items.length}`,
      );

      this.eventEmitter.emit(
        OrderCreatedEvent.EVENT,
        new OrderCreatedEvent(order.id, userId, total),
      );

      await this.mailService.sendOrderCreatedEmail(
        order.user.email,
        order.user.name || 'Cliente',
        order.id,
        Number(order.total),
      );

      this.logger.log(
        `Email de confirmación enviado a ${order.user.email} para orden ${order.id}`,
      );

      return order;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error creando orden para usuario ${userId}`,
        err.stack,
        {
          userId,
          addressId: dto.addressId,
          paymentMethod: dto.paymentMethod,
        },
      );
      throw error;
    }
  }

  async getUserOrders(userId: string, query: QueryOrdersDto) {
    this.logger.log(`Consultando órdenes de usuario ${userId}`);

    try {
      const { status, page = 1, limit = 10 } = query;

      const where: {
        userId: string;
        status?: OrderStatus;
      } = { userId };

      if (status) {
        where.status = status;
      }

      const [orders, total] = await Promise.all([
        this.prisma.order.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            items: {
              include: {
                variant: true,
              },
            },
            address: true,
          },
        }),
        this.prisma.order.count({ where }),
      ]);

      this.logger.log(
        `Usuario ${userId} - ${total} órdenes encontradas (página ${page})`,
      );

      return {
        data: orders,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error consultando órdenes de usuario ${userId}`,
        err.stack,
        {
          userId,
        },
      );
      throw error;
    }
  }

  async getOrderById(orderId: string, userId: string, userRole: Role) {
    this.logger.log(`Usuario ${userId} consultando orden ${orderId}`);

    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: {
          items: {
            include: {
              variant: {
                include: {
                  product: true,
                },
              },
            },
          },
          address: true,
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              phone: true,
            },
          },
        },
      });

      if (!order) {
        this.logger.warn(`Orden ${orderId} no encontrada`);
        throw new NotFoundException('Orden no encontrada');
      }

      if (order.userId !== userId && userRole === Role.USER) {
        this.logger.warn(
          `Usuario ${userId} intentó acceder a orden ${orderId} sin permisos`,
        );
        throw new ForbiddenException('No tienes permiso para ver esta orden');
      }

      this.logger.log(`Orden ${orderId} consultada exitosamente`);

      return order;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(`Error consultando orden ${orderId}`, err.stack, {
        orderId,
        userId,
        userRole,
      });
      throw error;
    }
  }

  async updateOrderStatus(
    orderId: string,
    dto: UpdateOrderStatusDto,
    userRole: Role,
    adminId?: string,
  ) {
    this.logger.log(
      `Actualizando estado de orden ${orderId} a ${dto.status} (rol: ${userRole})`,
    );

    try {
      if (userRole === Role.USER) {
        this.logger.warn(
          `Usuario con rol USER intentó actualizar orden ${orderId}`,
        );
        throw new ForbiddenException(
          'No tienes permiso para actualizar órdenes',
        );
      }

      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
      });

      if (!order) {
        this.logger.warn(`Orden ${orderId} no encontrada para actualización`);
        throw new NotFoundException('Orden no encontrada');
      }

      const updateData: {
        status: OrderStatus;
        adminNotes?: string;
        handledByAdminId?: string;
        paidAt?: Date;
        shippedAt?: Date;
        deliveredAt?: Date;
        cancelledAt?: Date | null;
      } = {
        status: dto.status,
        adminNotes: dto.adminNotes,
        ...(adminId && { handledByAdminId: adminId }),
      };

      const now = new Date();

      switch (dto.status) {
        case OrderStatus.PAGO_CONFIRMADO:
          updateData.paidAt = now;
          break;
        case OrderStatus.EN_CAMINO:
          updateData.shippedAt = now;
          break;
        case OrderStatus.ENTREGADO:
          updateData.deliveredAt = now;
          break;
        case OrderStatus.CANCELADO:
        case OrderStatus.ANULADA:
          updateData.cancelledAt = now;
          break;
      }

      const heldStock = holdsStock(order.status);
      const willHoldStock = holdsStock(dto.status);

      if (!heldStock && willHoldStock) {
        updateData.cancelledAt = null;
      }

      const updatedOrder = await this.prisma.$transaction(async (tx) => {
        await this.lockOrder(tx, orderId, order.status);

        if (heldStock !== willHoldStock) {
          const items = await tx.orderItem.findMany({ where: { orderId } });

          if (willHoldStock) {
            await this.takeStock(tx, items);
          } else {
            await this.returnStock(tx, items);
          }
        }

        return tx.order.update({
          where: { id: orderId },
          data: updateData,
          include: {
            items: {
              include: {
                variant: true,
              },
            },
            address: true,
            user: {
              select: {
                id: true,
                email: true,
                name: true,
                phone: true,
              },
            },
          },
        });
      }, TRANSACTION_OPTIONS);

      this.logger.log(
        `Orden ${orderId} actualizada exitosamente a estado ${dto.status}`,
      );

      this.eventEmitter.emit(
        OrderStatusUpdatedEvent.EVENT,
        new OrderStatusUpdatedEvent(orderId, order.status, dto.status),
      );

      if (
        dto.status === OrderStatus.PAGO_CONFIRMADO ||
        dto.status === OrderStatus.EN_CAMINO ||
        dto.status === OrderStatus.ENTREGADO
      ) {
        await this.mailService.sendOrderStatusEmail(
          updatedOrder.user.email,
          updatedOrder.user.name || 'Cliente',
          updatedOrder.id,
          dto.status,
        );

        this.logger.log(
          `Email de actualización enviado a ${updatedOrder.user.email} para orden ${orderId}`,
        );
      }

      return updatedOrder;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(`Error actualizando orden ${orderId}`, err.stack, {
        orderId,
        newStatus: dto.status,
        userRole,
      });
      throw error;
    }
  }

  async getAllOrders(query: QueryOrdersDto, userRole: Role) {
    this.logger.log(`Consultando todas las órdenes (rol: ${userRole})`);

    try {
      if (userRole === Role.USER) {
        this.logger.warn('Usuario con rol USER intentó ver todas las órdenes');
        throw new ForbiddenException(
          'No tienes permiso para ver todas las órdenes',
        );
      }

      const { status, page = 1, limit = 10 } = query;

      const where: {
        status?: OrderStatus;
      } = {};

      if (status) {
        where.status = status;
      }

      const [orders, total] = await Promise.all([
        this.prisma.order.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            items: {
              include: {
                variant: true,
              },
            },
            address: true,
            user: {
              select: {
                id: true,
                email: true,
                name: true,
                phone: true,
              },
            },
          },
        }),
        this.prisma.order.count({ where }),
      ]);

      this.logger.log(
        `Admin consultó ${total} órdenes totales (página ${page})`,
      );

      return {
        data: orders,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error('Error consultando todas las órdenes', err.stack, {
        userRole,
        errorMessage: err.message,
      });
      throw error;
    }
  }

  async updateOrderItem(
    orderId: string,
    itemId: string,
    dto: UpdateOrderItemDto,
    userRole: Role,
  ) {
    this.logger.log(
      `Actualizando item ${itemId} de orden ${orderId} (rol: ${userRole})`,
    );

    try {
      if (userRole !== Role.SUPER_ADMIN) {
        throw new ForbiddenException(
          'Solo SUPER_ADMIN puede editar items de órdenes',
        );
      }

      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });

      if (!order) throw new NotFoundException('Orden no encontrada');

      const item = order.items.find((i) => i.id === itemId);
      if (!item) throw new NotFoundException('Item no encontrado en la orden');

      const newVariant = await this.prisma.productVariant.findUnique({
        where: { id: dto.variantId },
        include: { product: { include: { category: true } } },
      });

      if (!newVariant) throw new NotFoundException('Variante no encontrada');

      const newItemSubtotal = Number(newVariant.price) * item.quantity;

      const updatedOrder = await this.prisma.$transaction(async (tx) => {
        await this.lockOrder(tx, orderId, order.status);

        const { count } = await tx.orderItem.updateMany({
          where: { id: itemId, variantId: item.variantId },
          data: {
            variantId: dto.variantId,
            productName: newVariant.product.name,
            ...this.getVariantSnapshot(newVariant),
            price: newVariant.price,
            subtotal: newItemSubtotal,
          },
        });

        if (count === 0) {
          throw new ConflictException(
            'El producto de la orden cambió mientras se procesaba. Recarga e intenta de nuevo',
          );
        }

        if (item.variantId !== dto.variantId && holdsStock(order.status)) {
          await this.takeStock(tx, [
            {
              variantId: dto.variantId,
              quantity: item.quantity,
              productName: newVariant.product.name,
            },
          ]);
          await this.returnStock(tx, [item]);
        }

        const allItems = await tx.orderItem.findMany({
          where: { orderId },
        });
        const newSubtotal = allItems.reduce(
          (sum, i) => sum + Number(i.subtotal),
          0,
        );

        return tx.order.update({
          where: { id: orderId },
          data: { subtotal: newSubtotal, total: newSubtotal },
          include: {
            items: {
              include: { variant: { include: { product: true } } },
            },
            address: true,
            user: {
              select: { id: true, email: true, name: true, phone: true },
            },
          },
        });
      }, TRANSACTION_OPTIONS);

      this.logger.log(
        `Item ${itemId} actualizado exitosamente en orden ${orderId}`,
      );

      return updatedOrder;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error actualizando item ${itemId} de orden ${orderId}`,
        err.stack,
      );
      throw error;
    }
  }

  async updatePaymentProof(
    orderId: string,
    userId: string,
    paymentProofUrl: string,
  ) {
    this.logger.log(
      `Usuario ${userId} subiendo comprobante para orden ${orderId}`,
    );

    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
      });

      if (!order) {
        this.logger.warn(
          `Orden ${orderId} no encontrada para subir comprobante`,
        );
        throw new NotFoundException('Orden no encontrada');
      }

      if (order.userId !== userId) {
        this.logger.warn(
          `Usuario ${userId} intentó subir comprobante a orden ${orderId} que no le pertenece`,
        );
        throw new ForbiddenException(
          'No tienes permiso para actualizar esta orden',
        );
      }

      if (order.status !== OrderStatus.PENDING_PAYMENT) {
        this.logger.warn(
          `Intento de subir comprobante a orden ${orderId} con estado ${order.status}`,
        );
        throw new BadRequestException(
          'Solo puedes subir comprobante si el pago está pendiente',
        );
      }

      const updatedOrder = await this.prisma.order.update({
        where: { id: orderId },
        data: { paymentProof: paymentProofUrl },
        include: {
          items: {
            include: {
              variant: true,
            },
          },
          address: true,
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              phone: true,
            },
          },
        },
      });

      this.logger.log(
        `Comprobante subido exitosamente para orden ${orderId} - URL: ${paymentProofUrl}`,
      );

      return updatedOrder;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error subiendo comprobante para orden ${orderId}`,
        err.stack,
        {
          orderId,
          userId,
          paymentProofUrl,
        },
      );
      throw error;
    }
  }
}
