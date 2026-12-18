-- Direct quantity entry for warehouse receiving. Additive only: no column is
-- renamed or removed, and existing rows keep their values.

-- AlterTable
-- epCount (EP Kasser) may now be empty (NULL), which is different from 0.
-- The earlier migration added it with DEFAULT 0, which schema.prisma never
-- declared; the default is dropped so an empty value is no longer silently
-- stored as 0. Existing rows keep their stored value.
ALTER TABLE "Receiving" ADD COLUMN     "receivedById" INTEGER,
ALTER COLUMN "epCount" DROP NOT NULL,
ALTER COLUMN "epCount" DROP DEFAULT;

-- AlterTable
-- The outstanding quantity just before the delivery, frozen when it is saved.
ALTER TABLE "ReceivingItem" ADD COLUMN     "quantityExpected" INTEGER;

-- AddForeignKey
-- RESTRICT keeps the record of who received goods; users are deactivated,
-- not deleted.
ALTER TABLE "Receiving" ADD CONSTRAINT "Receiving_receivedById_fkey" FOREIGN KEY ("receivedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
