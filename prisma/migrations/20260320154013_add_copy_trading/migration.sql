-- CreateTable
CREATE TABLE "copy_trader_profiles" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "avatarUrl" TEXT,
    "bio" TEXT,
    "strategy" TEXT,
    "profitSharePct" DECIMAL(6,2) NOT NULL DEFAULT 8,
    "minCopyAmount" DECIMAL(20,8) NOT NULL DEFAULT 25,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "copy_trader_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_follows" (
    "id" TEXT NOT NULL,
    "traderId" TEXT NOT NULL,
    "followerId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'fixed',
    "fixedAmount" DECIMAL(20,8) NOT NULL DEFAULT 50,
    "copyRatio" DECIMAL(10,4) NOT NULL DEFAULT 1,
    "maxPerTrade" DECIMAL(20,8),
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "copy_follows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_trades" (
    "id" TEXT NOT NULL,
    "followId" TEXT NOT NULL,
    "traderId" TEXT NOT NULL,
    "followerId" TEXT NOT NULL,
    "masterOrderId" TEXT NOT NULL,
    "followerOrderId" TEXT,
    "symbol" TEXT NOT NULL,
    "side" INTEGER NOT NULL,
    "type" INTEGER NOT NULL,
    "masterQty" DECIMAL(36,18) NOT NULL,
    "followerQty" DECIMAL(36,18) NOT NULL,
    "requestedPrice" DECIMAL(36,18),
    "status" TEXT NOT NULL DEFAULT 'queued',
    "failureReason" TEXT,
    "copiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "copy_trades_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "copy_trader_profiles_userId_key" ON "copy_trader_profiles"("userId");

-- CreateIndex
CREATE INDEX "copy_follows_followerId_status_idx" ON "copy_follows"("followerId", "status");

-- CreateIndex
CREATE INDEX "copy_follows_traderId_status_idx" ON "copy_follows"("traderId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "copy_follows_traderId_followerId_key" ON "copy_follows"("traderId", "followerId");

-- CreateIndex
CREATE INDEX "copy_trades_followerId_copiedAt_idx" ON "copy_trades"("followerId", "copiedAt");

-- CreateIndex
CREATE INDEX "copy_trades_traderId_copiedAt_idx" ON "copy_trades"("traderId", "copiedAt");

-- CreateIndex
CREATE UNIQUE INDEX "copy_trades_followId_masterOrderId_key" ON "copy_trades"("followId", "masterOrderId");

-- AddForeignKey
ALTER TABLE "copy_trader_profiles" ADD CONSTRAINT "copy_trader_profiles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_follows" ADD CONSTRAINT "copy_follows_traderId_fkey" FOREIGN KEY ("traderId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_follows" ADD CONSTRAINT "copy_follows_followerId_fkey" FOREIGN KEY ("followerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_trades" ADD CONSTRAINT "copy_trades_followId_fkey" FOREIGN KEY ("followId") REFERENCES "copy_follows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_trades" ADD CONSTRAINT "copy_trades_traderId_fkey" FOREIGN KEY ("traderId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_trades" ADD CONSTRAINT "copy_trades_followerId_fkey" FOREIGN KEY ("followerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
