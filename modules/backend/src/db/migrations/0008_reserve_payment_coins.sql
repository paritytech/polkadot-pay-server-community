CREATE TABLE "payment_coins" (
	"coin_address" text PRIMARY KEY NOT NULL,
	"payment_id" text NOT NULL,
	"created_at" bigint NOT NULL
);--> statement-breakpoint
ALTER TABLE "payment_coins" ADD CONSTRAINT "payment_coins_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_payment_coins_payment" ON "payment_coins" USING btree ("payment_id");--> statement-breakpoint
-- Reserve the coins of payments that already claimed some. Where two payments list the same coin, the one
-- that really moved it (its entry is a transaction hash, not the "found in the purse" marker) owns it, then a
-- settled payment, then the earliest claim. Failed payments keep the coins they claimed, as they do from now on.
INSERT INTO "payment_coins" ("coin_address", "payment_id", "created_at")
SELECT c.key, p.id, (extract(epoch FROM now()) * 1000)::bigint
FROM "payments" p, jsonb_object_keys(p.claim_included_coins) AS c(key)
WHERE p.status IN ('settling','confirming','settled','failed')
ORDER BY (p.claim_included_coins ->> c.key) LIKE '0x%' DESC, (p.status = 'settled') DESC,
  p.claimed_at NULLS LAST, p.created_at, p.id
ON CONFLICT ("coin_address") DO NOTHING;
