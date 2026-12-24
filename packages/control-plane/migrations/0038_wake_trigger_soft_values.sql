UPDATE deployment_limits SET limits = json_set(limits, '$.free.wakeTriggersPerSession.soft', 12)
  WHERE limits ->> '$.free.wakeTriggersPerSession.soft' = 20 AND limits ->> '$.free.wakeTriggersPerSession.hard' = 20;
UPDATE deployment_limits SET limits = json_set(limits, '$.free.wakeTriggersPerTenant.soft', 60)
  WHERE limits ->> '$.free.wakeTriggersPerTenant.soft' = 100 AND limits ->> '$.free.wakeTriggersPerTenant.hard' = 100;
UPDATE deployment_limits SET limits = json_set(limits, '$.configured.wakeTriggersPerSession.soft', 12)
  WHERE limits ->> '$.configured.wakeTriggersPerSession.soft' = 20 AND limits ->> '$.configured.wakeTriggersPerSession.hard' = 20;
UPDATE deployment_limits SET limits = json_set(limits, '$.configured.wakeTriggersPerTenant.soft', 60)
  WHERE limits ->> '$.configured.wakeTriggersPerTenant.soft' = 100 AND limits ->> '$.configured.wakeTriggersPerTenant.hard' = 100;
UPDATE deployment_limits SET limits = json_set(limits, '$.ceiling.wakeTriggersPerSession.soft', 34)
  WHERE limits ->> '$.ceiling.wakeTriggersPerSession.soft' = 57 AND limits ->> '$.ceiling.wakeTriggersPerSession.hard' = 57;
UPDATE deployment_limits SET limits = json_set(limits, '$.ceiling.wakeTriggersPerTenant.soft', 170)
  WHERE limits ->> '$.ceiling.wakeTriggersPerTenant.soft' = 290 AND limits ->> '$.ceiling.wakeTriggersPerTenant.hard' = 290;
