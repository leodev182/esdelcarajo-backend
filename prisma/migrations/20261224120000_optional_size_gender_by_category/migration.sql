-- AlterTable
ALTER TABLE "Category" ADD COLUMN     "hasSizes" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "variantShirtColor" TEXT,
ALTER COLUMN "variantSize" DROP NOT NULL,
ALTER COLUMN "variantGender" DROP NOT NULL;

-- AlterTable
ALTER TABLE "ProductVariant" ALTER COLUMN "gender" DROP NOT NULL,
ALTER COLUMN "size" DROP NOT NULL,
ALTER COLUMN "color" SET DEFAULT '';

-- DropIndex
DROP INDEX "ProductVariant_productId_gender_size_color_key";

-- CreateIndex
CREATE UNIQUE INDEX "ProductVariant_productId_gender_size_color_shirtColor_key" ON "ProductVariant"("productId", "gender", "size", "color", "shirtColor");

-- "Otras Vainas" no es ropa: sus productos no llevan talla ni género
UPDATE "Category" SET "hasSizes" = false WHERE "slug" = 'otras-vainas';
