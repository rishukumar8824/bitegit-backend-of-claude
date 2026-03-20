-- AlterTable
ALTER TABLE "kyc_submissions" ADD COLUMN     "aiFaceMatchScore" DOUBLE PRECISION,
ADD COLUMN     "aiFaceMatchStatus" TEXT,
ADD COLUMN     "aiFaceMatchSummary" TEXT,
ADD COLUMN     "aiReviewedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "push_tokens" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "push_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_alerts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "targetPrice" DECIMAL(36,18) NOT NULL,
    "lastKnownPrice" DECIMAL(36,18),
    "triggerPrice" DECIMAL(36,18),
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "repeat" BOOLEAN NOT NULL DEFAULT false,
    "notifPush" BOOLEAN NOT NULL DEFAULT true,
    "notifEmail" BOOLEAN NOT NULL DEFAULT false,
    "notifSms" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'active',
    "triggeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "price_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "p2p_escrows" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "hdIndex" INTEGER NOT NULL,
    "expectedAmount" DECIMAL(36,18) NOT NULL,
    "fundedAmount" DECIMAL(36,18) NOT NULL DEFAULT 0,
    "gasFundingTxHash" TEXT,
    "fundingTxHash" TEXT,
    "releaseTxHash" TEXT,
    "refundTxHash" TEXT,
    "buyerReleaseAddress" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'funding',
    "fundedAt" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "p2p_escrows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_conversations" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subject" TEXT,
    "category" TEXT NOT NULL DEFAULT 'general',
    "priority" TEXT NOT NULL DEFAULT 'medium',
    "status" TEXT NOT NULL DEFAULT 'open',
    "assignedAdminId" TEXT,
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "support_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_messages" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "senderId" TEXT,
    "senderRole" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "push_tokens_token_key" ON "push_tokens"("token");

-- CreateIndex
CREATE INDEX "push_tokens_userId_active_idx" ON "push_tokens"("userId", "active");

-- CreateIndex
CREATE INDEX "price_alerts_userId_status_enabled_idx" ON "price_alerts"("userId", "status", "enabled");

-- CreateIndex
CREATE INDEX "price_alerts_symbol_enabled_idx" ON "price_alerts"("symbol", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "p2p_escrows_orderId_key" ON "p2p_escrows"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "p2p_escrows_address_key" ON "p2p_escrows"("address");

-- CreateIndex
CREATE UNIQUE INDEX "p2p_escrows_hdIndex_key" ON "p2p_escrows"("hdIndex");

-- CreateIndex
CREATE INDEX "p2p_escrows_status_createdAt_idx" ON "p2p_escrows"("status", "createdAt");

-- CreateIndex
CREATE INDEX "support_conversations_userId_status_updatedAt_idx" ON "support_conversations"("userId", "status", "updatedAt");

-- CreateIndex
CREATE INDEX "support_conversations_status_updatedAt_idx" ON "support_conversations"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "support_messages_conversationId_createdAt_idx" ON "support_messages"("conversationId", "createdAt");

-- AddForeignKey
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_alerts" ADD CONSTRAINT "price_alerts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "p2p_escrows" ADD CONSTRAINT "p2p_escrows_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "p2p_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_conversations" ADD CONSTRAINT "support_conversations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "support_conversations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
