| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 2994 (2994..2994) | 19.8 | 31.3 | 52.7 | 73 | 2.7 / 1.8 / 1.9 / 0.9 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 477 MiB | 45.3 KiB | 0.01 |
