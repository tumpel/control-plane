DROP INDEX event_pages_signals;
CREATE INDEX event_pages_signals ON event_pages (first_event_id)
WHERE instr(events, '"event":"SoftLimitPassed"') > 0 OR instr(events, '"event":"UsageNearLimit"') > 0 OR instr(events, '"event":"WakeTriggersNearLimit"') > 0;
