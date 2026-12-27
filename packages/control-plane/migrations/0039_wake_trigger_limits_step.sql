UPDATE deployment_limits SET limits = json_set(limits, '$.free.wakeTriggersPerSession.soft', 18, '$.free.wakeTriggersPerSession.hard', 30)
  WHERE limits ->> '$.free.wakeTriggersPerSession.soft' = 12 AND limits ->> '$.free.wakeTriggersPerSession.hard' = 20;
UPDATE deployment_limits SET limits = json_set(limits, '$.free.wakeTriggersPerTenant.soft', 70, '$.free.wakeTriggersPerTenant.hard', 120)
  WHERE limits ->> '$.free.wakeTriggersPerTenant.soft' = 60 AND limits ->> '$.free.wakeTriggersPerTenant.hard' = 100;
UPDATE deployment_limits SET limits = json_set(limits, '$.configured.wakeTriggersPerSession.soft', 18, '$.configured.wakeTriggersPerSession.hard', 30)
  WHERE limits ->> '$.configured.wakeTriggersPerSession.soft' = 12 AND limits ->> '$.configured.wakeTriggersPerSession.hard' = 20;
UPDATE deployment_limits SET limits = json_set(limits, '$.configured.wakeTriggersPerTenant.soft', 70, '$.configured.wakeTriggersPerTenant.hard', 120)
  WHERE limits ->> '$.configured.wakeTriggersPerTenant.soft' = 60 AND limits ->> '$.configured.wakeTriggersPerTenant.hard' = 100;
UPDATE deployment_limits SET limits = json_set(limits, '$.ceiling.wakeTriggersPerSession.soft', 50, '$.ceiling.wakeTriggersPerSession.hard', 84)
  WHERE limits ->> '$.ceiling.wakeTriggersPerSession.soft' = 34 AND limits ->> '$.ceiling.wakeTriggersPerSession.hard' = 57;
UPDATE deployment_limits SET limits = json_set(limits, '$.ceiling.wakeTriggersPerTenant.soft', 200, '$.ceiling.wakeTriggersPerTenant.hard', 340)
  WHERE limits ->> '$.ceiling.wakeTriggersPerTenant.soft' = 170 AND limits ->> '$.ceiling.wakeTriggersPerTenant.hard' = 290;
