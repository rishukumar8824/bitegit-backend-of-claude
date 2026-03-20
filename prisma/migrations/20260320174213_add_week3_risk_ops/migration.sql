-- AlterTable
ALTER TABLE "withdrawals" ADD COLUMN     "reviewRequired" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "riskLevel" TEXT,
ADD COLUMN     "riskReasons" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "riskScore" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "risk_config" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "maxLeverage" INTEGER NOT NULL DEFAULT 100,
    "maxWithdrawalAmount" DECIMAL(36,18) NOT NULL DEFAULT 50000,
    "minWithdrawalAmount" DECIMAL(36,18) NOT NULL DEFAULT 10,
    "amlRiskThreshold" INTEGER NOT NULL DEFAULT 75,
    "velocityWindowMinutes" INTEGER NOT NULL DEFAULT 60,
    "velocityMaxWithdrawals" INTEGER NOT NULL DEFAULT 5,
    "autoBlockHighRiskIps" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "risk_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "blocked_ips" (
    "id" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "reason" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "blockedByUserId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "blocked_ips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_events" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "type" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "riskScore" INTEGER NOT NULL DEFAULT 0,
    "title" TEXT,
    "reason" TEXT,
    "ipAddress" TEXT,
    "entityType" TEXT,
    "entityId" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "security_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compliance_flags" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "type" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "source" TEXT NOT NULL DEFAULT 'manual',
    "reason" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "linkedEventId" TEXT,
    "createdByUserId" TEXT,
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "compliance_flags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_request_logs" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "role" TEXT,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "module" TEXT,
    "action" TEXT,
    "statusCode" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "ipAddress" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_request_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "blocked_ips_ipAddress_key" ON "blocked_ips"("ipAddress");

-- CreateIndex
CREATE INDEX "blocked_ips_active_createdAt_idx" ON "blocked_ips"("active", "createdAt");

-- CreateIndex
CREATE INDEX "security_events_status_severity_createdAt_idx" ON "security_events"("status", "severity", "createdAt");

-- CreateIndex
CREATE INDEX "security_events_userId_createdAt_idx" ON "security_events"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "security_events_entityType_entityId_idx" ON "security_events"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "compliance_flags_status_severity_createdAt_idx" ON "compliance_flags"("status", "severity", "createdAt");

-- CreateIndex
CREATE INDEX "compliance_flags_userId_createdAt_idx" ON "compliance_flags"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "compliance_flags_entityType_entityId_idx" ON "compliance_flags"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "api_request_logs_createdAt_idx" ON "api_request_logs"("createdAt");

-- CreateIndex
CREATE INDEX "api_request_logs_module_createdAt_idx" ON "api_request_logs"("module", "createdAt");

-- CreateIndex
CREATE INDEX "api_request_logs_statusCode_createdAt_idx" ON "api_request_logs"("statusCode", "createdAt");
