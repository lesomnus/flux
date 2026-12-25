| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.4 | 8.2 | 21.5 | 37 | 1.7 / 0.1 / 2.2 / 2.1 |  |
| fanout-1000x100: deliveries | 1 | 100043 (100043..100043) | 8.8 | 14.2 | 27.4 | 55 | 1.7 / 0.1 / 2.2 / 2.1 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
