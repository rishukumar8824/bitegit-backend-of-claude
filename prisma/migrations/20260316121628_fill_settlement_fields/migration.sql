/*
  Warnings:

  - You are about to alter the column `price` on the `fills` table. The data in that column could be lost. The data in that column will be cast from `Decimal(65,30)` to `Decimal(36,18)`.
  - You are about to alter the column `qty` on the `fills` table. The data in that column could be lost. The data in that column will be cast from `Decimal(65,30)` to `Decimal(36,18)`.
  - You are about to alter the column `fee` on the `fills` table. The data in that column could be lost. The data in that column will be cast from `Decimal(65,30)` to `Decimal(36,18)`.

*/
-- AlterTable
ALTER TABLE "fills" ADD COLUMN     "quoteQty" DECIMAL(36,18) NOT NULL DEFAULT 0,
ADD COLUMN     "side" INTEGER NOT NULL DEFAULT 0,
ALTER COLUMN "price" SET DATA TYPE DECIMAL(36,18),
ALTER COLUMN "qty" SET DATA TYPE DECIMAL(36,18),
ALTER COLUMN "fee" SET DATA TYPE DECIMAL(36,18),
ALTER COLUMN "tradeId" SET DEFAULT '';

-- AddForeignKey
ALTER TABLE "fills" ADD CONSTRAINT "fills_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
