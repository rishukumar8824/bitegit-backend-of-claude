-- CreateTable
CREATE TABLE "earn_positions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "walletAccountId" TEXT NOT NULL,
    "productCode" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "apy" DECIMAL(10,4) NOT NULL,
    "lockDays" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'active',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockEndsAt" TIMESTAMP(3),
    "nextPayoutAt" TIMESTAMP(3) NOT NULL,
    "lastPayoutAt" TIMESTAMP(3),
    "totalRewardsPaid" DECIMAL(36,18) NOT NULL DEFAULT 0,
    "unstakedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "earn_positions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "earn_payouts" (
    "id" TEXT NOT NULL,
    "positionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "payoutDay" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "earn_payouts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "earn_positions_userId_status_idx" ON "earn_positions"("userId", "status");

-- CreateIndex
CREATE INDEX "earn_positions_status_nextPayoutAt_idx" ON "earn_positions"("status", "nextPayoutAt");

-- CreateIndex
CREATE INDEX "earn_payouts_userId_payoutDay_idx" ON "earn_payouts"("userId", "payoutDay");

-- CreateIndex
CREATE UNIQUE INDEX "earn_payouts_positionId_payoutDay_key" ON "earn_payouts"("positionId", "payoutDay");

-- AddForeignKey
ALTER TABLE "earn_positions" ADD CONSTRAINT "earn_positions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "earn_positions" ADD CONSTRAINT "earn_positions_walletAccountId_fkey" FOREIGN KEY ("walletAccountId") REFERENCES "wallet_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "earn_payouts" ADD CONSTRAINT "earn_payouts_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "earn_positions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "earn_payouts" ADD CONSTRAINT "earn_payouts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
