-- bulk-data-reviewed: one small JSON document for the deployment and one per tenant with limits of its own, written only when a person changes them
CREATE TABLE deployment_limits (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  limits TEXT NOT NULL CHECK (json_valid(limits)),
  updated_at INTEGER NOT NULL
);

CREATE TABLE tenant_limit_overrides (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  overrides TEXT NOT NULL CHECK (json_valid(overrides)),
  updated_at INTEGER NOT NULL
);

INSERT INTO deployment_limits (singleton, limits, updated_at) VALUES (1, '{
  "defaultTier": "Configured",
  "free": {
    "writes": { "soft": { "perMinute": 120, "burst": 120 }, "hard": { "perMinute": 200, "burst": 400 } },
    "reads": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "webhookDeliveries": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "hostFrames": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "usage": [
      { "measure": "Requests", "window": "Day", "soft": 32000, "hard": 40000 },
      { "measure": "RowsWritten", "window": "Day", "soft": 64000, "hard": 80000 },
      { "measure": "RowsRead", "window": "Day", "soft": 3200000, "hard": 4000000 }
    ]
  },
  "configured": {
    "writes": { "soft": { "perMinute": 120, "burst": 120 }, "hard": { "perMinute": 200, "burst": 400 } },
    "reads": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "webhookDeliveries": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "hostFrames": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "usage": [
      { "measure": "RowsWritten", "window": "Hour", "soft": 2640000, "hard": 3300000 },
      { "measure": "RowsRead", "window": "Hour", "soft": 80000000, "hard": 100000000 }
    ]
  },
  "ceiling": {
    "writes": { "soft": { "perMinute": 120, "burst": 120 }, "hard": { "perMinute": 200, "burst": 400 } },
    "reads": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "webhookDeliveries": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "hostFrames": { "soft": { "perMinute": 360, "burst": 360 }, "hard": { "perMinute": 600, "burst": 1200 } },
    "usage": [
      { "measure": "RowsWritten", "window": "Hour", "soft": 2640000, "hard": 3300000 },
      { "measure": "RowsRead", "window": "Hour", "soft": 80000000, "hard": 100000000 }
    ]
  }
}', 0);
