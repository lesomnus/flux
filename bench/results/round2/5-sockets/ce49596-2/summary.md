| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 3074 (3074..3074) | 19.3 | 30.1 | 48.0 | 67 | 2.7 / 1.8 / 1.9 / 0.9 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 462 MiB | 43.8 KiB | 0.01 |
