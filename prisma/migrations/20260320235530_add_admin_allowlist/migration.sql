-- CreateTable
CREATE TABLE "admin_allowed_ips" (
    "id" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "label" TEXT,
    "note" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdByUserId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_allowed_ips_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_allowed_ips_ipAddress_key" ON "admin_allowed_ips"("ipAddress");

-- CreateIndex
CREATE INDEX "admin_allowed_ips_active_createdAt_idx" ON "admin_allowed_ips"("active", "createdAt");
