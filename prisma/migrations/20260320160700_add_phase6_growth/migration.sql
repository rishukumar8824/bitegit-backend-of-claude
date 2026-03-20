-- CreateTable
CREATE TABLE "referral_commissions" (
    "id" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "referredUserId" TEXT NOT NULL,
    "fillId" TEXT,
    "currency" TEXT NOT NULL,
    "marketType" TEXT NOT NULL DEFAULT 'Spot',
    "symbol" TEXT,
    "feeAmount" DECIMAL(36,18) NOT NULL,
    "commissionRate" DECIMAL(10,4) NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_commissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "launchpad_projects" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "tokenSymbol" TEXT NOT NULL,
    "tokenName" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "salePrice" DECIMAL(20,8) NOT NULL,
    "listingPrice" DECIMAL(20,8),
    "totalRaiseTarget" DECIMAL(36,18) NOT NULL,
    "raisedAmount" DECIMAL(36,18) NOT NULL DEFAULT 0,
    "hardCap" DECIMAL(36,18) NOT NULL,
    "softCap" DECIMAL(36,18) NOT NULL,
    "totalAllocation" DECIMAL(36,18) NOT NULL,
    "minSubscription" DECIMAL(36,18) NOT NULL DEFAULT 50,
    "maxSubscription" DECIMAL(36,18) NOT NULL DEFAULT 10000,
    "requiredVipLevel" INTEGER NOT NULL DEFAULT 0,
    "requiredKycLevel" INTEGER NOT NULL DEFAULT 1,
    "requiredHoldCurrency" TEXT,
    "requiredHoldAmount" DECIMAL(36,18),
    "bannerColor" TEXT,
    "subscriptionStartsAt" TIMESTAMP(3) NOT NULL,
    "subscriptionEndsAt" TIMESTAMP(3) NOT NULL,
    "distributionAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'upcoming',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "launchpad_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "launchpad_subscriptions" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "walletAccountId" TEXT NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "tokenAllocation" DECIMAL(36,18) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'subscribed',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "launchpad_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trading_competitions" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "marketScope" TEXT NOT NULL DEFAULT 'spot',
    "prizePool" DECIMAL(36,18) NOT NULL,
    "rewardCurrency" TEXT NOT NULL DEFAULT 'USDT',
    "status" TEXT NOT NULL DEFAULT 'upcoming',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "rules" JSONB NOT NULL DEFAULT '[]',
    "bannerTitle" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trading_competitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competition_entries" (
    "id" TEXT NOT NULL,
    "competitionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "nickname" TEXT,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competition_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "referral_commissions_referrerId_createdAt_idx" ON "referral_commissions"("referrerId", "createdAt");

-- CreateIndex
CREATE INDEX "referral_commissions_referredUserId_createdAt_idx" ON "referral_commissions"("referredUserId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "referral_commissions_fillId_referrerId_key" ON "referral_commissions"("fillId", "referrerId");

-- CreateIndex
CREATE UNIQUE INDEX "launchpad_projects_slug_key" ON "launchpad_projects"("slug");

-- CreateIndex
CREATE INDEX "launchpad_projects_status_subscriptionStartsAt_idx" ON "launchpad_projects"("status", "subscriptionStartsAt");

-- CreateIndex
CREATE INDEX "launchpad_subscriptions_userId_createdAt_idx" ON "launchpad_subscriptions"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "launchpad_subscriptions_projectId_userId_key" ON "launchpad_subscriptions"("projectId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "trading_competitions_slug_key" ON "trading_competitions"("slug");

-- CreateIndex
CREATE INDEX "trading_competitions_status_startsAt_idx" ON "trading_competitions"("status", "startsAt");

-- CreateIndex
CREATE INDEX "competition_entries_userId_joinedAt_idx" ON "competition_entries"("userId", "joinedAt");

-- CreateIndex
CREATE UNIQUE INDEX "competition_entries_competitionId_userId_key" ON "competition_entries"("competitionId", "userId");

-- AddForeignKey
ALTER TABLE "referral_commissions" ADD CONSTRAINT "referral_commissions_referrerId_fkey" FOREIGN KEY ("referrerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_commissions" ADD CONSTRAINT "referral_commissions_referredUserId_fkey" FOREIGN KEY ("referredUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "launchpad_subscriptions" ADD CONSTRAINT "launchpad_subscriptions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "launchpad_projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "launchpad_subscriptions" ADD CONSTRAINT "launchpad_subscriptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "launchpad_subscriptions" ADD CONSTRAINT "launchpad_subscriptions_walletAccountId_fkey" FOREIGN KEY ("walletAccountId") REFERENCES "wallet_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "competition_entries" ADD CONSTRAINT "competition_entries_competitionId_fkey" FOREIGN KEY ("competitionId") REFERENCES "trading_competitions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "competition_entries" ADD CONSTRAINT "competition_entries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
