UPDATE deployment_limits SET limits = json_patch(limits, '{
  "free": {
    "wakeTriggersPerSession": { "soft": 20, "hard": 20 },
    "wakeTriggersPerTenant": { "soft": 100, "hard": 100 }
  },
  "configured": {
    "wakeTriggersPerSession": { "soft": 20, "hard": 20 },
    "wakeTriggersPerTenant": { "soft": 100, "hard": 100 }
  },
  "ceiling": {
    "wakeTriggersPerSession": { "soft": 57, "hard": 57 },
    "wakeTriggersPerTenant": { "soft": 290, "hard": 290 }
  }
}');
