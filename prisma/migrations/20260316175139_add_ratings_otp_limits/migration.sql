-- CreateTable
CREATE TABLE "p2p_ratings" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "raterId" TEXT NOT NULL,
    "rateeId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "role" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "p2p_ratings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "otp_records" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "target" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "used" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "otp_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "withdrawal_daily_limits" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "totalUsdt" DECIMAL(36,18) NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "withdrawal_daily_limits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "p2p_ratings_rateeId_idx" ON "p2p_ratings"("rateeId");

-- CreateIndex
CREATE UNIQUE INDEX "p2p_ratings_orderId_raterId_key" ON "p2p_ratings"("orderId", "raterId");

-- CreateIndex
CREATE INDEX "otp_records_target_type_idx" ON "otp_records"("target", "type");

-- CreateIndex
CREATE UNIQUE INDEX "withdrawal_daily_limits_userId_date_key" ON "withdrawal_daily_limits"("userId", "date");

-- AddForeignKey
ALTER TABLE "p2p_ratings" ADD CONSTRAINT "p2p_ratings_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "p2p_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "p2p_ratings" ADD CONSTRAINT "p2p_ratings_raterId_fkey" FOREIGN KEY ("raterId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "p2p_ratings" ADD CONSTRAINT "p2p_ratings_rateeId_fkey" FOREIGN KEY ("rateeId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
