| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 2646 (2646..2646) | 22.5 | 34.9 | 53.7 | 79 | 2.5 / 1.6 / 1.7 / 1.5 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 454 MiB | 42.8 KiB | 0.01 |
