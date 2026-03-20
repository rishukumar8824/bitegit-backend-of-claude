-- AlterTable
ALTER TABLE "withdrawals" ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "retryCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "network_configs" (
    "id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "minDeposit" DECIMAL(20,8) NOT NULL DEFAULT 1,
    "minWithdraw" DECIMAL(20,8) NOT NULL DEFAULT 5,
    "withdrawFee" DECIMAL(20,8) NOT NULL DEFAULT 1,
    "requiredConfs" INTEGER NOT NULL DEFAULT 12,
    "rpcUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "network_configs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "network_configs_network_key" ON "network_configs"("network");
