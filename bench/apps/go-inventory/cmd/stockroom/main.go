// Command stockroom keeps the stock of a small shop.
package main

import (
	"fmt"
	"os"
	"time"

	"stockroom/internal/cli"
)

func main() {
	if err := cli.Run(os.Args[1:], os.Stdout, time.Now); err != nil {
		fmt.Fprintln(os.Stderr, "stockroom:", err)
		os.Exit(1)
	}
}
