| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 4.9 | 14.0 | 44.3 | 65 | 1.7 / 0.1 / 2.1 / 2.7 |  |
| fanout-1000x100: deliveries | 1 | 100039 (100039..100039) | 10.8 | 21.1 | 47.4 | 87 | 1.7 / 0.1 / 2.1 / 2.7 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
