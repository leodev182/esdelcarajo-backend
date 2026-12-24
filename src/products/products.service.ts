import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import {
  ProductCreatedEvent,
  ProductUpdatedEvent,
  ProductDeletedEvent,
} from '../events/product.events';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { CreateVariantDto } from './dto/create-variant.dto';
import { UpdateVariantDto } from './dto/update-variant.dto';
import { CreateProductImageDto } from './dto/create-product-image.dto';
import { QueryProductsDto } from './dto/query-products.dto';
import {
  Gender,
  Prisma,
  Product,
  ProductImage,
  ProductVariant,
  Size,
} from '@prisma/client';

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Genera un slug amigable para URLs a partir de un nombre
   */
  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
  }

  /**
   * Exige talla y género si la categoría los usa; si no, los deja vacíos.
   */
  private resolveSizeAndGender(
    hasSizes: boolean,
    size?: Size | null,
    gender?: Gender | null,
  ) {
    if (!hasSizes) return { size: null, gender: null };

    if (!size || !gender) {
      throw new BadRequestException(
        'La talla y el género son obligatorios en esta categoría',
      );
    }

    return { size, gender };
  }

  /**
   * El índice único de la DB no detecta repetidos cuando talla y género son null,
   * ni cuando el color solo cambia en mayúsculas.
   */
  private async assertVariantIsUnique(
    productId: string,
    variant: {
      size: Size | null;
      gender: Gender | null;
      color: string;
      shirtColor: string | null;
    },
    excludeId?: string,
  ) {
    const duplicate = await this.prisma.productVariant.findFirst({
      where: {
        productId,
        isActive: true,
        size: variant.size,
        gender: variant.gender,
        color: { equals: variant.color, mode: 'insensitive' },
        shirtColor: variant.shirtColor
          ? { equals: variant.shirtColor, mode: 'insensitive' }
          : null,
        ...(excludeId && { NOT: { id: excludeId } }),
      },
    });

    if (duplicate) {
      throw new ConflictException(
        `Ya existe una variante igual en este producto (SKU "${duplicate.sku}")`,
      );
    }
  }

  /**
   * Crea un nuevo producto
   */
  async create(createProductDto: CreateProductDto): Promise<Product> {
    this.logger.log(`Creando producto: ${createProductDto.name}`);

    try {
      const slug: string = this.generateSlug(createProductDto.name);

      const conflictingOnCreate: Product | null =
        await this.prisma.product.findFirst({ where: { slug } });

      if (conflictingOnCreate) {
        if (conflictingOnCreate.isActive) {
          this.logger.warn(`Producto activo con slug "${slug}" ya existe`);
          throw new ConflictException(
            `Ya existe un producto activo con el nombre "${createProductDto.name}"`,
          );
        }
        // Inactivo legacy — liberar slug
        await this.prisma.product.update({
          where: { id: conflictingOnCreate.id },
          data: { slug: `${slug}--deleted-${conflictingOnCreate.id.slice(0, 8)}` },
        });
        this.logger.log(`Slug liberado de producto inactivo ${conflictingOnCreate.id} para nuevo producto`);
      }

      const category = await this.prisma.category.findUnique({
        where: { id: createProductDto.categoryId },
      });

      if (!category) {
        this.logger.warn(
          `Categoría ${createProductDto.categoryId} no encontrada`,
        );
        throw new NotFoundException(
          `Categoría con ID "${createProductDto.categoryId}" no encontrada`,
        );
      }

      if (createProductDto.subcategoryId) {
        const subcategory = await this.prisma.subcategory.findUnique({
          where: { id: createProductDto.subcategoryId },
        });

        if (!subcategory) {
          this.logger.warn(
            `Subcategoría ${createProductDto.subcategoryId} no encontrada`,
          );
          throw new NotFoundException(
            `Subcategoría con ID "${createProductDto.subcategoryId}" no encontrada`,
          );
        }

        if (subcategory.categoryId !== createProductDto.categoryId) {
          this.logger.warn(
            `Subcategoría ${createProductDto.subcategoryId} no pertenece a categoría ${createProductDto.categoryId}`,
          );
          throw new BadRequestException(
            'La subcategoría no pertenece a la categoría especificada',
          );
        }
      }

      const product = await this.prisma.product.create({
        data: {
          ...createProductDto,
          slug,
        } as Prisma.ProductUncheckedCreateInput,
        include: {
          category: true,
          subcategory: true,
        },
      });

      this.logger.log(
        `Producto creado exitosamente - ID: ${product.id}, Slug: ${slug}`,
      );

      this.eventEmitter.emit(
        ProductCreatedEvent.EVENT,
        new ProductCreatedEvent(product.id, product.name),
      );

      return product;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error creando producto: ${createProductDto.name}`,
        err.stack,
        { productName: createProductDto.name },
      );
      throw error;
    }
  }

  /**
   * Obtiene productos con filtros, búsqueda y paginación
   */
  async findAll(query: QueryProductsDto) {
    this.logger.log(`Consultando productos - Página: ${query.page || 1}`);

    try {
      const {
        search,
        categoryId,
        subcategoryId,
        gender,
        size,
        isFeatured,
        inStock,
        includeAll,
        page = 1,
        limit = 12,
        sortBy = 'createdAt',
        sortOrder = 'desc',
      } = query;

      const skip: number = (page - 1) * limit;

      type WhereClause = {
        isActive?: boolean;
        OR?: Array<{
          name?: { contains: string; mode: 'insensitive' };
          description?: { contains: string; mode: 'insensitive' };
        }>;
        categoryId?: string;
        subcategoryId?: string;
        isFeatured?: boolean;
        variants?: {
          some: {
            isActive: boolean;
            gender?: typeof gender;
            size?: typeof size;
            stock?: { gt: number };
          };
        };
      };

      const where: WhereClause = {
        ...(includeAll
          ? (query.isActive !== undefined ? { isActive: query.isActive } : {})
          : { isActive: query.isActive ?? true }),
      };

      if (search) {
        where.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
        ];
      }

      if (categoryId) {
        where.categoryId = categoryId;
      }

      if (subcategoryId) {
        where.subcategoryId = subcategoryId;
      }

      if (isFeatured !== undefined) {
        where.isFeatured = isFeatured;
      }

      if (gender || size || inStock) {
        where.variants = {
          some: {
            isActive: true,
            ...(gender && { gender }),
            ...(size && { size }),
            ...(inStock && { stock: { gt: 0 } }),
          },
        };
      }

      const [products, total] = await Promise.all([
        this.prisma.product.findMany({
          where,
          skip,
          take: limit,
          orderBy: { [sortBy]: sortOrder },
          include: {
            category: true,
            subcategory: true,
            variants: {
              where: { isActive: true },
              orderBy: { createdAt: 'asc' },
              include: {
                images: {
                  include: {
                    image: true,
                  },
                },
              },
            },
            images: {
              where: { isActive: true },
              orderBy: { order: 'asc' },
              include: {
                variants: {
                  include: {
                    variant: true,
                  },
                },
              },
            },
          },
        }),
        this.prisma.product.count({ where }),
      ]);

      this.logger.log(
        `${total} productos encontrados - Página ${page}/${Math.ceil(total / limit)}`,
      );

      return {
        data: products,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error('Error consultando productos', err.stack);
      throw error;
    }
  }

  /**
   * Obtiene un producto por ID con todas sus relaciones
   */
  async findOne(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        category: true,
        subcategory: true,
        variants: {
          where: { isActive: true },
          orderBy: { createdAt: 'asc' },
          include: {
            images: {
              include: {
                image: true,
              },
            },
          },
        },
        images: {
          where: { isActive: true },
          orderBy: { order: 'asc' },
          include: {
            variants: {
              include: {
                variant: true,
              },
            },
          },
        },
        tags: {
          include: {
            tag: true,
          },
        },
      },
    });

    if (!product) {
      this.logger.warn(`Producto con ID "${id}" no encontrado`);
      throw new NotFoundException(`Producto con ID "${id}" no encontrado`);
    }

    return product;
  }

  /**
   * Obtener un producto por slug
   */
  async findBySlug(slug: string) {
    const product = await this.prisma.product.findFirst({
      where: {
        slug: slug,
        isActive: true,
      },
      include: {
        category: true,
        subcategory: true,
        variants: {
          where: { isActive: true },
          orderBy: { createdAt: 'asc' },
          include: {
            images: {
              include: {
                image: true,
              },
            },
          },
        },
        images: {
          where: { isActive: true },
          orderBy: { order: 'asc' },
          include: {
            variants: {
              include: {
                variant: true,
              },
            },
          },
        },
        tags: {
          include: {
            tag: true,
          },
        },
      },
    });

    if (!product) {
      this.logger.warn(`Producto con slug "${slug}" no encontrado`);
      throw new NotFoundException(`Producto con slug "${slug}" no encontrado`);
    }

    return product;
  }

  /**
   * Actualiza un producto existente
   */
  async update(
    id: string,
    updateProductDto: UpdateProductDto,
  ): Promise<Product> {
    this.logger.log(`Actualizando producto ${id}`);

    try {
      await this.findOne(id);

      let slug: string | undefined;
      if (updateProductDto.name) {
        slug = this.generateSlug(updateProductDto.name);

        const conflicting: Product | null =
          await this.prisma.product.findFirst({
            where: { slug, NOT: { id } },
          });

        if (conflicting) {
          if (conflicting.isActive) {
            this.logger.warn(`Slug "${slug}" ya existe en otro producto activo`);
            throw new ConflictException(`Ya existe un producto activo con ese nombre`);
          }
          // Producto inactivo ocupa el slug — liberarlo para que no bloquee
          await this.prisma.product.update({
            where: { id: conflicting.id },
            data: { slug: `${slug}--deleted-${conflicting.id.slice(0, 8)}` },
          });
          this.logger.log(`Slug liberado de producto inactivo ${conflicting.id}`);
        }
      }

      if (updateProductDto.categoryId) {
        const category = await this.prisma.category.findUnique({
          where: { id: updateProductDto.categoryId },
        });

        if (!category) {
          this.logger.warn(
            `Categoría ${updateProductDto.categoryId} no encontrada`,
          );
          throw new NotFoundException(
            `Categoría con ID "${updateProductDto.categoryId}" no encontrada`,
          );
        }
      }

      if (updateProductDto.subcategoryId) {
        const subcategory = await this.prisma.subcategory.findUnique({
          where: { id: updateProductDto.subcategoryId },
        });

        if (!subcategory) {
          this.logger.warn(
            `Subcategoría ${updateProductDto.subcategoryId} no encontrada`,
          );
          throw new NotFoundException(
            `Subcategoría con ID "${updateProductDto.subcategoryId}" no encontrada`,
          );
        }
      }

      const product = await this.prisma.product.update({
        where: { id },
        data: {
          ...updateProductDto,
          ...(slug && { slug }),
        },
        include: {
          category: true,
          subcategory: true,
        },
      });

      this.logger.log(`Producto ${id} actualizado exitosamente`);

      this.eventEmitter.emit(
        ProductUpdatedEvent.EVENT,
        new ProductUpdatedEvent(product.id, product.name),
      );

      return product;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(`Error actualizando producto ${id}`, err.stack, { id });
      throw error;
    }
  }

  /**
   * Elimina un producto (soft delete) liberando todos sus constraints únicos
   */
  async remove(id: string): Promise<Product> {
    this.logger.log(`Desactivando producto ${id}`);

    try {
      const existing = await this.findOne(id);
      const suffix = `--deleted-${id.slice(0, 8)}`;

      // Liberar slug del producto
      await this.prisma.product.update({
        where: { id },
        data: { isActive: false, slug: `${existing.slug}${suffix}` },
      });

      // Liberar constraints únicos de todas las variantes del producto
      const variants = await this.prisma.productVariant.findMany({
        where: { productId: id, isActive: true },
      });

      for (const v of variants) {
        await this.prisma.productVariant.update({
          where: { id: v.id },
          data: {
            isActive: false,
            sku: `${v.sku}${suffix}`,
            color: v.color ? `${v.color}${suffix}` : `__deleted${suffix}`,
          },
        });
      }

      this.logger.log(`Producto ${id} y ${variants.length} variantes desactivados`);

      const product = await this.prisma.product.findUnique({ where: { id } }) as Product;

      this.eventEmitter.emit(
        ProductDeletedEvent.EVENT,
        new ProductDeletedEvent(product.id, product.name),
      );

      return product;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(`Error desactivando producto ${id}`, err.stack, { id });
      throw error;
    }
  }

  /**
   * Crea una nueva variante de producto
   */
  async createVariant(
    createVariantDto: CreateVariantDto,
  ): Promise<ProductVariant> {
    this.logger.log(
      `Creando variante para producto ${createVariantDto.productId} - SKU: ${createVariantDto.sku}`,
    );

    try {
      const product = await this.prisma.product.findUnique({
        where: { id: createVariantDto.productId },
        include: { category: true },
      });

      if (!product) {
        this.logger.warn(
          `Producto ${createVariantDto.productId} no encontrado`,
        );
        throw new NotFoundException(
          `Producto con ID "${createVariantDto.productId}" no encontrado`,
        );
      }

      const { size, gender } = this.resolveSizeAndGender(
        product.category.hasSizes,
        createVariantDto.size,
        createVariantDto.gender,
      );

      await this.assertVariantIsUnique(product.id, {
        size,
        gender,
        color: createVariantDto.color ?? '',
        shirtColor: createVariantDto.shirtColor,
      });

      const conflictingVariant: ProductVariant | null =
        await this.prisma.productVariant.findFirst({
          where: { sku: createVariantDto.sku },
        });

      if (conflictingVariant) {
        if (conflictingVariant.isActive) {
          this.logger.warn(`SKU "${createVariantDto.sku}" ya existe en variante activa`);
          throw new ConflictException(
            `Ya existe una variante activa con el SKU "${createVariantDto.sku}"`,
          );
        }
        // Variante inactiva ocupa el SKU — liberarlo
        await this.prisma.productVariant.update({
          where: { id: conflictingVariant.id },
          data: { sku: `${createVariantDto.sku}--D${conflictingVariant.id.slice(0, 6)}` },
        });
        this.logger.log(`SKU liberado de variante inactiva ${conflictingVariant.id}`);
      }

      const variant = await this.prisma.productVariant.create({
        data: {
          ...createVariantDto,
          size,
          gender,
          isActive: true,
        } as Prisma.ProductVariantUncheckedCreateInput,
      });

      this.logger.log(
        `Variante creada exitosamente - ID: ${variant.id}, SKU: ${variant.sku}, Stock: ${variant.stock}`,
      );

      return variant;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error creando variante - SKU: ${createVariantDto.sku}`,
        err.stack,
        { sku: createVariantDto.sku, productId: createVariantDto.productId },
      );
      throw error;
    }
  }

  /**
   * Obtiene todas las variantes de un producto
   */
  async findVariantsByProduct(productId: string): Promise<ProductVariant[]> {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
    });

    if (!product) {
      this.logger.warn(`Producto ${productId} no encontrado`);
      throw new NotFoundException(
        `Producto con ID "${productId}" no encontrado`,
      );
    }

    return this.prisma.productVariant.findMany({
      where: {
        productId,
        isActive: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Actualiza una variante existente
   * Desactiva automáticamente si stock = 0
   */
  async updateVariant(
    id: string,
    updateVariantDto: UpdateVariantDto,
  ): Promise<ProductVariant> {
    this.logger.log(`Actualizando variante ${id}`);

    try {
      const variant = await this.prisma.productVariant.findUnique({
        where: { id },
        include: { product: { include: { category: true } } },
      });

      if (!variant) {
        this.logger.warn(`Variante ${id} no encontrada`);
        throw new NotFoundException(`Variante con ID "${id}" no encontrada`);
      }

      const { size, gender } = this.resolveSizeAndGender(
        variant.product.category.hasSizes,
        updateVariantDto.size ?? variant.size,
        updateVariantDto.gender ?? variant.gender,
      );

      await this.assertVariantIsUnique(
        variant.productId,
        {
          size,
          gender,
          color: updateVariantDto.color ?? variant.color,
          shirtColor: updateVariantDto.shirtColor ?? variant.shirtColor,
        },
        id,
      );

      if (updateVariantDto.sku && updateVariantDto.sku !== variant.sku) {
        const existingVariant: ProductVariant | null =
          await this.prisma.productVariant.findFirst({
            where: { sku: updateVariantDto.sku, isActive: true, NOT: { id } },
          });

        if (existingVariant) {
          this.logger.warn(`SKU "${updateVariantDto.sku}" ya existe en variante activa`);
          throw new ConflictException(
            `Ya existe una variante activa con el SKU "${updateVariantDto.sku}"`,
          );
        }
      }

      const updatedVariant = await this.prisma.productVariant.update({
        where: { id },
        data: { ...updateVariantDto, size, gender },
      });

      this.logger.log(`Variante ${id} actualizada exitosamente`);

      return updatedVariant;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(`Error actualizando variante ${id}`, err.stack, { id });
      throw error;
    }
  }

  /**
   * Elimina una variante (soft delete)
   */
  async removeVariant(id: string): Promise<ProductVariant> {
    this.logger.log(`Eliminando variante ${id}`);

    try {
      const variant = await this.prisma.productVariant.findUnique({
        where: { id },
        include: { _count: { select: { orderItems: true } } },
      });

      if (!variant) {
        this.logger.warn(`Variante ${id} no encontrada`);
        throw new NotFoundException(`Variante con ID "${id}" no encontrada`);
      }

      // Si tiene órdenes asociadas, soft delete para preservar historial
      if (variant._count.orderItems > 0) {
        const softDeleted = await this.prisma.productVariant.update({
          where: { id },
          data: { isActive: false },
        });
        this.logger.log(`Variante ${id} desactivada (tiene ${variant._count.orderItems} órdenes)`);
        return softDeleted;
      }

      // Sin órdenes: hard delete para liberar el SKU
      const deleted = await this.prisma.productVariant.delete({ where: { id } });
      this.logger.log(`Variante ${id} eliminada definitivamente`);
      return deleted;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(`Error eliminando variante ${id}`, err.stack, { id });
      throw error;
    }
  }

  /**
   * Agrega una imagen a un producto y la asocia con múltiples variantes
   * Valida que no se excedan 5 imágenes por producto
   */
  async addImage(createImageDto: CreateProductImageDto): Promise<ProductImage> {
    this.logger.log(`Agregando imagen a producto ${createImageDto.productId}`);

    try {
      const product = await this.prisma.product.findUnique({
        where: { id: createImageDto.productId },
        include: {
          images: {
            where: { isActive: true },
          },
        },
      });

      if (!product) {
        this.logger.warn(`Producto ${createImageDto.productId} no encontrado`);
        throw new NotFoundException(
          `Producto con ID "${createImageDto.productId}" no encontrado`,
        );
      }

      if (createImageDto.variantIds && createImageDto.variantIds.length > 0) {
        for (const variantId of createImageDto.variantIds) {
          const variant = await this.prisma.productVariant.findUnique({
            where: { id: variantId },
          });

          if (!variant) {
            this.logger.warn(`Variante ${variantId} no encontrada`);
            throw new NotFoundException(
              `Variante con ID "${variantId}" no encontrada`,
            );
          }

          if (variant.productId !== createImageDto.productId) {
            this.logger.warn(
              `Variante ${variantId} no pertenece a producto ${createImageDto.productId}`,
            );
            throw new BadRequestException(
              `La variante ${variantId} no pertenece al producto especificado`,
            );
          }
        }
      }

      if (product.images.length >= 5) {
        this.logger.warn(
          `Producto ${createImageDto.productId} ya tiene 5 imágenes`,
        );
        throw new BadRequestException(
          'No se pueden agregar más de 5 imágenes por producto',
        );
      }

      // Calcular order automáticamente para evitar conflictos
      const nextOrder = product.images.length > 0
        ? Math.max(...product.images.map((img) => img.order)) + 1
        : 1;

      const { variantIds, order: _order, ...imageData } = createImageDto;

      const image = await this.prisma.productImage.create({
        data: {
          ...imageData,
          order: nextOrder,
          ...(variantIds &&
            variantIds.length > 0 && {
              variants: {
                create: variantIds.map((variantId) => ({
                  variant: {
                    connect: { id: variantId },
                  },
                })),
              },
            }),
        } as any,
        include: {
          variants: {
            include: {
              variant: true,
            },
          },
        },
      });

      this.logger.log(
        `Imagen agregada exitosamente - ID: ${image.id}, Producto: ${createImageDto.productId}, Variantes: ${variantIds?.length || 0}`,
      );

      return image;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error agregando imagen a producto ${createImageDto.productId}`,
        err.stack,
        { productId: createImageDto.productId },
      );
      throw error;
    }
  }

  /**
   * Elimina una imagen de producto (soft delete)
   */
  async updateImageVariants(
    imageId: string,
    variantIds: string[],
  ): Promise<ProductImage> {
    this.logger.log(`Actualizando variantes de imagen ${imageId}`);

    try {
      const image = await this.prisma.productImage.findUnique({
        where: { id: imageId },
        include: { variants: true },
      });

      if (!image) {
        throw new NotFoundException(`Imagen con ID "${imageId}" no encontrada`);
      }

      await this.prisma.productImageVariant.deleteMany({
        where: { imageId },
      });

      const updated = await this.prisma.productImage.update({
        where: { id: imageId },
        data: {
          variants: {
            create: variantIds.map((variantId) => ({
              variant: { connect: { id: variantId } },
            })),
          },
        },
        include: {
          variants: { include: { variant: true } },
        },
      });

      this.logger.log(
        `Imagen ${imageId} ahora asociada a ${variantIds.length} variante(s)`,
      );

      return updated;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(
        `Error actualizando variantes de imagen ${imageId}`,
        err.stack,
      );
      throw error;
    }
  }

  async removeImage(id: string): Promise<ProductImage> {
    this.logger.log(`Desactivando imagen ${id}`);

    try {
      const image = await this.prisma.productImage.findUnique({
        where: { id },
      });

      if (!image) {
        this.logger.warn(`Imagen ${id} no encontrada`);
        throw new NotFoundException(`Imagen con ID "${id}" no encontrada`);
      }

      const deletedImage = await this.prisma.productImage.update({
        where: { id },
        data: { isActive: false },
      });

      this.logger.log(`Imagen ${id} desactivada exitosamente`);

      return deletedImage;
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      this.logger.error(`Error desactivando imagen ${id}`, err.stack, { id });
      throw error;
    }
  }
}
