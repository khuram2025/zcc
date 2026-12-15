-- DRAFT for ADR 0022 (build plan P0-06). Not applied: migrate.sh only reads deploy/compose/migrations/.
-- Move it there once the ADR is approved and 064 is confirmed free.
--
-- One conversation per customer interaction (voice call or digital thread), with ordered segments
-- (ai, queue, agent, ivr, voicemail, callback). Built by reporting from JetStream events; reporting is the
-- only writer.

CREATE TABLE rpt_conversations (
  tenant_id                 uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id           uuid NOT NULL,
  channel                   text NOT NULL CHECK (channel IN ('voice', 'chat', 'whatsapp', 'email', 'sms')),
  direction                 text CHECK (direction IN ('inbound', 'outbound')),
  customer_id               uuid,
  language                  text CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  started_at                timestamptz NOT NULL,
  ended_at                  timestamptz,
  handled_by                text CHECK (handled_by IN ('ai', 'agent', 'ai_then_agent', 'self_service', 'none')),
  resolved_by               text CHECK (resolved_by IN ('ai', 'agent', 'none')),
  outcome                   text CHECK (outcome IN ('resolved', 'handed_over', 'abandoned', 'callback', 'voicemail',
                                                    'failed')),
  reason                    text CHECK (length(reason) <= 200),
  topics                    text[] NOT NULL DEFAULT '{}',
  sentiment_start           double precision CHECK (sentiment_start BETWEEN -1 AND 1),
  sentiment_end             double precision CHECK (sentiment_end BETWEEN -1 AND 1),
  csat                      smallint CHECK (csat BETWEEN 1 AND 5),
  first_contact_resolution  boolean,
  wait_seconds              double precision,
  talk_seconds              double precision,
  ai_seconds                double precision,
  transfers                 integer NOT NULL DEFAULT 0,
  last_event_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id)
);
CREATE INDEX rpt_conversations_time_idx ON rpt_conversations (tenant_id, started_at);
CREATE INDEX rpt_conversations_customer_idx ON rpt_conversations (tenant_id, customer_id, started_at)
  WHERE customer_id IS NOT NULL;
CREATE INDEX rpt_conversations_open_idx ON rpt_conversations (last_event_at) WHERE ended_at IS NULL;

CREATE TABLE rpt_conversation_segments (
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('ai', 'queue', 'agent', 'ivr', 'voicemail', 'callback')),
  source_id        text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 100), -- session, contact or offer id
  seq              integer NOT NULL,
  handler          text CHECK (length(handler) <= 100),                       -- AI agent id, agent id or queue id
  started_at       timestamptz NOT NULL,
  ended_at         timestamptz,
  outcome          text CHECK (length(outcome) <= 40),
  PRIMARY KEY (tenant_id, conversation_id, kind, source_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES rpt_conversations (tenant_id, conversation_id) ON DELETE CASCADE
);

ALTER TABLE rpt_settings ADD COLUMN fcr_days smallint NOT NULL DEFAULT 7 CHECK (fcr_days BETWEEN 1 AND 90);

-- One customer table for the company: channels keeps writing chn_customers; voice identities come through its API.
ALTER TABLE chn_customer_identities DROP CONSTRAINT chn_customer_identities_kind_check;
ALTER TABLE chn_customer_identities ADD CONSTRAINT chn_customer_identities_kind_check
  CHECK (kind IN ('phone', 'email', 'web_visitor', 'whatsapp', 'crm'));
CREATE VIEW customers WITH (security_invoker = true) AS
  SELECT id, tenant_id, display_name, language, merged_into, created_at, updated_at FROM chn_customers;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rpt_conversations', 'rpt_conversation_segments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON rpt_conversations, rpt_conversation_segments TO zen_app;
GRANT SELECT ON customers TO zen_app;
-- Report queries see the facts but not who the customer is.
GRANT SELECT (tenant_id, conversation_id, channel, direction, language, started_at, ended_at, handled_by, resolved_by,
              outcome, reason, topics, sentiment_start, sentiment_end, csat, first_contact_resolution, wait_seconds,
              talk_seconds, ai_seconds, transfers)
  ON rpt_conversations TO zen_report_reader;
GRANT SELECT ON rpt_conversation_segments TO zen_report_reader;
