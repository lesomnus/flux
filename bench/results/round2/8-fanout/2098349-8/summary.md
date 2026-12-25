| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.7 | 11.0 | 29.5 | 66 | 1.7 / 0.1 / 2.2 / 2.3 |  |
| fanout-1000x100: deliveries | 1 | 100004 (100004..100004) | 9.4 | 18.0 | 38.3 | 102 | 1.7 / 0.1 / 2.2 / 2.3 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
