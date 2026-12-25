<?php
/**
 * The buyer's WhatsApp answer to "do you confirm this cash on delivery order?", written to the order.
 *
 * Bodhinox Connect posts { order_id, answer, answered_at, set_status } to bodhinox/v1/cod-answer, signed with the store's
 * secret. The answer becomes an order note and, when the buyer cancelled and the workspace chose a status, that status,
 * unless the order was changed after the buyer answered: the message can arrive hours later. The same answer twice changes
 * nothing. The answer "unanswered" (since 1.4.0) means the buyer did not confirm in time and the workspace cancels such orders:
 * it never replaces an answer the buyer gave. Nothing is read back: the reply only says whether it was saved and whether the status was kept.
 *
 * @package BodhinoxConnect
 */

defined( 'ABSPATH' ) || exit;

/**
 * The signed route.
 */
class Bodhinox_Connect_Cod {

	const META    = '_bodhinox_cod_answer';
	const KEPT    = '_bodhinox_cod_status_kept'; // 'yes': the answer came too late to change the status.
	const MAX_AGE = 3600; // Seconds between our clock and the sender's.

	/**
	 * Registers the route.
	 */
	public static function init() {
		add_action( 'rest_api_init', array( __CLASS__, 'register' ) );
	}

	/**
	 * POST bodhinox/v1/cod-answer.
	 */
	public static function register() {
		register_rest_route(
			'bodhinox/v1',
			'/cod-answer',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'answer' ),
				'permission_callback' => array( __CLASS__, 'allowed' ),
			)
		);
	}

	/**
	 * Only a fresh message signed with this store's secret passes. No order is loaded before this.
	 *
	 * @param WP_REST_Request $request The request.
	 * @return true|WP_Error
	 */
	public static function allowed( $request ) {
		$body     = (string) $request->get_body();
		$given    = (string) $request->get_header( 'x_bodhinox_signature' );
		$expected = Bodhinox_Connect_Settings::sign( "bodhinox-cod-v1\n", $body );
		$data     = json_decode( $body, true );
		if ( '' === $expected || ! hash_equals( $expected, $given )
			|| ! is_array( $data ) || ! isset( $data['sent_at'] ) || ! is_int( $data['sent_at'] )
			|| abs( time() - $data['sent_at'] ) > self::MAX_AGE ) {
			return new WP_Error( 'bodhinox_unauthorized', 'Not authorized', array( 'status' => 401 ) );
		}
		return true;
	}

	/**
	 * Saves the answer on the order.
	 *
	 * @param WP_REST_Request $request The request, already checked by allowed().
	 * @return WP_REST_Response|WP_Error
	 */
	public static function answer( $request ) {
		$data       = json_decode( (string) $request->get_body(), true );
		$order_id   = isset( $data['order_id'] ) ? $data['order_id'] : null;
		$answer     = isset( $data['answer'] ) ? $data['answer'] : null;
		$set_status = isset( $data['set_status'] ) ? $data['set_status'] : null;
		if ( ! is_string( $order_id ) || ! preg_match( '/^\d{1,20}$/D', $order_id )
			|| ! in_array( $answer, array( 'confirmed', 'declined', 'unanswered' ), true )
			|| ! in_array( $set_status, array( null, 'on-hold', 'cancelled' ), true ) ) {
			return new WP_Error( 'bodhinox_invalid', 'Invalid message', array( 'status' => 400 ) );
		}
		$order = wc_get_order( (int) $order_id );
		if ( ! $order instanceof WC_Order || 'cod' !== $order->get_payment_method() ) {
			return new WP_Error( 'bodhinox_order_not_found', 'Order not found', array( 'status' => 404 ) );
		}
		if ( $answer === $order->get_meta( self::META ) ) {
			return self::saved( 'already', false, 'yes' === $order->get_meta( self::KEPT ) );
		}

		// The buyer's own answer wins over "no answer in time".
		if ( 'unanswered' === $answer && in_array( $order->get_meta( self::META ), array( 'confirmed', 'declined' ), true ) ) {
			return self::saved( 'already', false, true );
		}

		if ( 'confirmed' === $answer ) {
			$note = __( 'The customer confirmed this cash on delivery order on WhatsApp.', 'bodhinox-connect' );
		} elseif ( 'declined' === $answer ) {
			$note = __( 'The customer cancelled this cash on delivery order on WhatsApp.', 'bodhinox-connect' );
		} else {
			$note = __( 'The customer did not confirm this cash on delivery order on WhatsApp in time.', 'bodhinox-connect' );
		}
		$order->update_meta_data( self::META, $answer );
		// update_status() adds no note when the status stays the same.
		$wanted = in_array( $answer, array( 'declined', 'unanswered' ), true ) && null !== $set_status && $set_status !== $order->get_status();
		if ( $wanted && self::untouched( $order, $data ) ) {
			// Saves the answer and the status together.
			if ( ! $order->update_status( $set_status, $note ) ) {
				return new WP_Error( 'bodhinox_not_saved', 'The order could not be saved', array( 'status' => 500 ) );
			}
			return self::saved( 'saved', true, false );
		}
		if ( $wanted ) {
			$order->update_meta_data( self::KEPT, 'yes' );
			$note .= ' ' . __( 'The order was changed after the answer, so its status was left as it is.', 'bodhinox-connect' );
		}
		$order->add_order_note( $note );
		$order->save();
		return self::saved( 'saved', false, $wanted );
	}

	/**
	 * Whether the order still waits and nobody changed it since the buyer answered. Without the time of the answer: no.
	 *
	 * @param WC_Order $order The order, before any change of ours.
	 * @param array    $data  The message.
	 * @return bool
	 */
	private static function untouched( $order, $data ) {
		$modified = $order->get_date_modified();
		if ( ! isset( $data['answered_at'] ) || ! is_int( $data['answered_at'] ) || ! $modified
			|| ! $order->has_status( array( 'pending', 'on-hold', 'processing' ) ) ) {
			return false;
		}
		// How long ago the answer was comes from the sender's clock alone, so a wrong clock in the shop does not matter.
		return $modified->getTimestamp() <= time() - max( 0, $data['sent_at'] - $data['answered_at'] );
	}

	/**
	 * The success reply.
	 *
	 * @param string $result         'saved' or 'already'.
	 * @param bool   $status_changed Whether the order's status changed.
	 * @param bool   $status_kept    Whether a wanted status was left out because the order had moved on.
	 * @return WP_REST_Response
	 */
	private static function saved( $result, $status_changed, $status_kept ) {
		return new WP_REST_Response(
			array(
				'ok'             => true,
				'result'         => $result,
				'status_changed' => $status_changed,
				'status_kept'    => $status_kept,
			),
			200
		);
	}
}
