| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 2941 (2941..2941) | 20.3 | 31.2 | 56.4 | 88 | 2.7 / 1.8 / 1.8 / 0.9 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 451 MiB | 42.3 KiB | 0.01 |
