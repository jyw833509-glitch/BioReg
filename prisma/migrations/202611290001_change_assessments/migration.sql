CREATE TABLE "change_assessments" (
  "event_id" TEXT NOT NULL REFERENCES "change_events"("id") ON DELETE RESTRICT,
  "policy_version" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "assessment" JSONB NOT NULL,
  "assessed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("event_id", "policy_version")
);
CREATE INDEX "change_assessments_category_idx" ON "change_assessments"("category");
CREATE FUNCTION preserve_change_assessment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Change assessments are append-only; append a new policy revision'; END;
$$;
CREATE TRIGGER change_assessment_immutable BEFORE UPDATE OR DELETE ON "change_assessments"
FOR EACH ROW EXECUTE FUNCTION preserve_change_assessment();
