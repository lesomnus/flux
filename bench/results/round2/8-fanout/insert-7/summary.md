| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 10.7 | 43.8 | 91.2 | 154 | 1.7 / 0.1 / 1.9 / 3.5 |  |
| fanout-1000x100: deliveries | 1 | 100003 (100003..100003) | 18.5 | 54.3 | 102.2 | 189 | 1.7 / 0.1 / 1.9 / 3.5 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
