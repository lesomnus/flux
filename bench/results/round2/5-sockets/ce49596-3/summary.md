| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 3043 (3043..3043) | 19.5 | 30.4 | 49.3 | 69 | 2.7 / 1.8 / 1.9 / 1.0 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 446 MiB | 41.9 KiB | 0.01 |
