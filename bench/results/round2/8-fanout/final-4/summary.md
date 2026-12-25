| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.2 | 10.0 | 35.7 | 61 | 1.7 / 0.1 / 2.1 / 2.4 |  |
| fanout-1000x100: deliveries | 1 | 100080 (100080..100080) | 8.8 | 17.2 | 42.7 | 106 | 1.7 / 0.1 / 2.1 / 2.4 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
