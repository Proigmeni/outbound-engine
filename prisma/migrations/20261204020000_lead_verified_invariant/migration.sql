-- A lead can only progress past verification (toward drafting and sending) when
-- the verifier said VALID. INVALID, CATCH_ALL, RISKY and UNKNOWN addresses can
-- never be VERIFIED, QUALIFIED, RESEARCHED or ENROLLED, whatever the code does.
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_progress_requires_valid_email"
  CHECK ("status" NOT IN ('VERIFIED', 'QUALIFIED', 'RESEARCHED', 'ENROLLED') OR "verificationStatus" = 'VALID');
