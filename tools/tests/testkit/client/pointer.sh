# requires: the testkit client container's X display with xdotool, xwd and netpbm, and numbered request files pointer-request-<n>.txt ("click x y" or "capture <name>") in /work/user/script-output
# produces: each request's pointer click or root-window PNG capture in order, logged to pointer.log
# does not: skip a missing request number (it waits for each in turn), accept capture names outside [A-Za-z0-9_.-], or continue after an unknown request (it exits)
set -eu
output=/work/user/script-output
log="$output/pointer.log"
n=1
while true; do
	request="$output/pointer-request-$n.txt"
	while [ ! -f "$request" ]; do sleep 0.2; done
	sleep 0.2
	read -r action x1 y1 _ < "$request"
	case "$action" in
	click)
		echo "$(date -u +%FT%TZ) click $x1,$y1" >> "$log"
		xdotool mousemove "$x1" "$y1"
		sleep 0.1
		xdotool click 1
		sleep 0.1
		xdotool mousemove 800 20
		;;
	capture)
		case "$x1" in *[!A-Za-z0-9_.-]*|"") echo "bad capture name: $x1" >> "$log"; exit 1 ;; esac
		echo "$(date -u +%FT%TZ) capture $x1" >> "$log"
		xwd -root -silent -display "$DISPLAY" | xwdtopnm 2>/dev/null | pnmtopng > "$output/$x1.tmp"
		mv "$output/$x1.tmp" "$output/$x1"
		;;
	*)
		echo "unknown request: $action" >> "$log"
		exit 1
		;;
	esac
	echo "$(date -u +%FT%TZ) done $n" >> "$log"
	n=$((n + 1))
done
