ALTER TABLE "tickets"
ADD COLUMN "thread" jsonb DEFAULT '[]'::jsonb NOT NULL;
