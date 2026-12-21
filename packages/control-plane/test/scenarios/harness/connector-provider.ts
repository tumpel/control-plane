import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";

const PROVIDER_HOST = "provider.scenario.test";

export const PROVIDER_CERT = `-----BEGIN CERTIFICATE-----
MIIBhTCCASygAwIBAgIBATAKBggqhkjOPQQDAjAhMR8wHQYDVQQDDBZwcm92aWRl
ci5zY2VuYXJpby50ZXN0MB4XDTI2MDEwMTAwMDAwMFoXDTM2MDEwMTAwMDAwMFow
ITEfMB0GA1UEAwwWcHJvdmlkZXIuc2NlbmFyaW8udGVzdDBZMBMGByqGSM49AgEG
CCqGSM49AwEHA0IABFrEgVfLsSBzzOvSsHZz+Fa6UNI16bO+kxB/N8cl3hdiD4Ox
D8TOGjiEmkXJWdpY+l6dL1tXxRy5yzVfrMj/wNejVTBTMCEGA1UdEQQaMBiCFnBy
b3ZpZGVyLnNjZW5hcmlvLnRlc3QwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQU
o6KV/mhWBB+9hm+kGYZ/Xa3q8IcwCgYIKoZIzj0EAwIDRwAwRAIgRwI4jNp+rcpZ
1xTlkFzcmwARdXMl7g3QGBYTCOZ9b84CIHRq2kNGRSFiYLAoc/yKgU9YZ0aOdQXL
+RMrQQiY7jzg
-----END CERTIFICATE-----`;

export const providerLookup: LookupFunction = (hostname, options, callback) => {
  if (hostname !== PROVIDER_HOST && hostname.endsWith(".test")) {
    callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }), []);
  } else if (hostname !== PROVIDER_HOST) {
    lookup(hostname, options, callback);
  } else if (options.all === true) {
    callback(null, [{ address: "127.0.0.1", family: 4 }]);
  } else {
    callback(null, "127.0.0.1", 4);
  }
};
